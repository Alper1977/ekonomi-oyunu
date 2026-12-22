const express = require('express');
const http = require('http'); 
const { Server } = require('socket.io'); 
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const Database = require('better-sqlite3');
const fs = require('fs');
const crypto = require('crypto');
const http2 = require('http2');
function hashNo(s) { s = String(s); let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 10; }
const rateLimit = require('express-rate-limit'); 

function sifreHashle(sifre) { 
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(sifre), salt, 64).toString('hex');
    return `scrypt$${salt}$${hash}`; 
}

function sifreDogruMu(sifre, kayitli) {
    if (typeof kayitli !== 'string') return false;
    if (kayitli.startsWith('scrypt$')) {
        const [, salt, hash] = kayitli.split('$');
        const test = crypto.scryptSync(String(sifre), salt, 64);
        const hashBuf = Buffer.from(hash, 'hex');
        return hashBuf.length === test.length && crypto.timingSafeEqual(hashBuf, test);
    }
    return kayitli === String(sifre); // eski düz metin kayıtlar
}
function krediErkenKapamaTutari(kr, faizOranlari) {
    if (!kr || !(kr.kalanBorc > 0)) return 0;
    if (kr.icradanKalanBorc) return kr.kalanBorc;
    const taksit = Number(kr.taksit || kr.taksitTutu) || 0;
    let i = (kr.faiz !== undefined && kr.faiz !== null) ? Number(kr.faiz) : NaN;
    if (isNaN(i)) {
        let y = (faizOranlari && faizOranlari.yatirimKredisiYuzde !== undefined) ? Number(faizOranlari.yatirimKredisiYuzde) : 5;
        i = y > 1 ? y / 100 : y;
    }
    if (taksit <= 0 || i <= 0) return kr.kalanBorc;
    const n = Math.max(1, Math.round(kr.kalanBorc / taksit));
    const p = taksit * (1 - Math.pow(1 + i, -n)) / i;
    return Math.min(kr.kalanBorc, Math.max(0, p));
}
function krediFaiziAl(kr, faizOranlari) {
    let f = (kr && kr.faiz !== undefined && kr.faiz !== null) ? Number(kr.faiz) : NaN;
    if (isNaN(f)) {
        const y = (faizOranlari && faizOranlari.yatirimKredisiYuzde !== undefined) ? Number(faizOranlari.yatirimKredisiYuzde) : 5;
        f = y > 1 ? y / 100 : y;
    }
    return f;
}

// Krediye anapara ödemesi: kalan vade korunur, taksit ve toplam faiz küçülür. Silinen faizi döner.
function krediyeAnaparaOde(kr, miktar, faizOranlari) {
    const eskiKalan = kr.kalanBorc;
    const p = krediErkenKapamaTutari(kr, faizOranlari);
    const taksit = Number(kr.taksit || kr.taksitTutu) || 0;
    const i = krediFaiziAl(kr, faizOranlari);
    if (taksit <= 0 || i <= 0) {
        kr.kalanBorc = Math.max(0, kr.kalanBorc - miktar);
        if (taksit > 0) {
            const nn = Math.max(1, Math.round(eskiKalan / taksit));
            kr.taksit = kr.kalanBorc / nn;
            kr.taksitTutu = kr.taksit;
        }
        return 0;
    }
    const n = Math.max(1, Math.round(eskiKalan / taksit));
    const yeniAnapara = Math.max(0, p - miktar);
    const yeniTaksit = yeniAnapara * i / (1 - Math.pow(1 + i, -n));
    kr.faiz = i;
    kr.taksit = yeniTaksit;
    kr.taksitTutu = yeniTaksit;
    kr.kalanBorc = yeniTaksit * n;
    return Math.max(0, (eskiKalan - kr.kalanBorc) - miktar);
}

// Grup kredilerinde (ör. 30 daire) kalan anaparaya göre fazla blokeleri kaldırır. Kaldırılan sayıyı döner.
function krediGrupBlokeDengele(p, faizOranlari) {
    let kalkan = 0;
    (p.krediler || []).forEach(kr => {
        if (!kr || !(kr.kalanBorc > 0) || kr.icradanKalanBorc) return;
        const bagli = (p.varliklar || []).filter(v => v && v.bloke && v.krediID && String(v.krediID) === String(kr.id));
        if (bagli.length === 0) return;
        const pay = krediErkenKapamaTutari(kr, faizOranlari);
        if (!(kr.birim > 0)) { kr.faiz = krediFaiziAl(kr, faizOranlari); kr.birim = pay / bagli.length; }
        const izinli = Math.max(1, Math.ceil(pay / kr.birim - 1e-6));
        const fazla = bagli.length - izinli;
        bagli.sort((a, b) => (a.durum === 'ilan-aktif' ? 1 : 0) - (b.durum === 'ilan-aktif' ? 1 : 0));
        for (let k = 0; k < fazla; k++) { bagli[k].bloke = false; bagli[k].krediID = null; kalkan++; }
    });
    return kalkan;
}

// İCRA: kredinin bağlı olduğu varlıklar, borç karşılanana kadar tek tek satılır
function icraUygula(portfoy, kr, satisFiyatlari, faizOranlari) {
    const bagliler = () => (portfoy.varliklar || []).filter(v => v && v.krediID && kr.id && String(v.krediID) === String(kr.id));
    if (bagliler().length === 0) { kr.silinecek = false; return; }

    const tam = krediErkenKapamaTutari(kr, faizOranlari);
    let toplamSatis = 0;
    while (tam - toplamSatis > 0.5 && bagliler().length > 0) {
        const v = bagliler()[0];
        const fiyat = (satisFiyatlari && satisFiyatlari[v.isim]) ? Number(satisFiyatlari[v.isim]) : 10000000;
        portfoy.varliklar = portfoy.varliklar.filter(x => x && x.id !== v.id);
        toplamSatis += fiyat;
    }
    let nakit = portfoy.nakit !== undefined ? Number(portfoy.nakit) : Number(portfoy.para || 0);
    if (toplamSatis >= tam - 0.5) {
        nakit += Math.max(0, toplamSatis - tam);
        kr.kalanBorc = 0;
        kr.silinecek = true;
        portfoy.varliklar.forEach(v => {
            if (v && v.krediID && String(v.krediID) === String(kr.id)) { v.bloke = false; v.krediID = null; }
        });
    } else {
        kr.kalanBorc = tam - toplamSatis;
        kr.ustUsteOdenmeyen = 0;
        kr.silinecek = false;
        kr.icradanKalanBorc = true;
        kr.taksit = 0;
    }
    portfoy.nakit = nakit;
    portfoy.para = nakit;
}
const app = express(); 
const server = http.createServer(app);  
const io = new Server(server);   

app.set('trust proxy', 1);

// --- 🛡️ GÜVENLİK BAŞLIKLARI ---
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    // Betik kaynaklarını kısıtlamayan, uygulamayı bozmayacak koruyucu yönergeler: sayfanın başka sitede çerçeveye alınmasını (clickjacking),
    // <base> enjeksiyonunu, eklenti yüklemeyi ve formun başka adrese yönlendirilmesini engeller
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'");
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');   // kişisel veriler hiçbir yerde önbelleğe alınmasın
    next();
});
// --- /GÜVENLİK BAŞLIKLARI ---

app.use(express.json({ limit: '2mb' }));   // büyük portföyler (yüzlerce konut) kaydedilebilsin
// Yanıtları sıkıştırır (index.html ~5 kat küçülür). "compression" paketi kurulu değilse sessizce atlanır.
try { app.use(require('compression')()); console.log('[performans] gzip sıkıştırma açık'); }
catch (e) { console.log('[performans] "compression" paketi yok, sıkıştırma kapalı (isteğe bağlı: package.json dependencies içine "compression" ekleyin)'); }
// 700 ms'den uzun süren istekleri günlüğe yazar (yavaşlık olursa nedenini bulmak için)
app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => { const ms = Date.now() - t0; if (ms > 700) console.log(`[yavaş] ${req.method} ${req.path} ${ms}ms`); });
    next();
});
// Sadece gerekli dosyalar yayınlanır. Tüm klasörü açmak server.js kodunu (ve disk bağlanmazsa veritabanını) herkese açar.
app.get('/resimler.js', (req, res) => res.sendFile(__dirname + '/resimler.js'));
if (fs.existsSync(__dirname + '/public')) app.use(express.static(__dirname + '/public', { dotfiles: 'deny', index: false }));

console.log("Klasördeki dosyalar:", fs.readdirSync(__dirname));   

app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html'); 
});
const SAYFA_BASI = '<!DOCTYPE html><html lang="tr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Ecarix</title><style>body{font-family:Arial,sans-serif;max-width:700px;margin:20px auto;padding:0 16px;line-height:1.6;color:#222}h1{font-size:22px}h2{font-size:16px;margin-top:20px}a{color:#0b5ed7}</style></head><body>';
const SAYFA_SONU = '</body></html>';

app.get('/gizlilik-politikasi', (req, res) => {
  res.send(SAYFA_BASI + '<h1>Ecarix Gizlilik Politikası ve KVKK Aydınlatma Metni</h1><h2>1. Veri Sorumlusu</h2><p>Alper Halit Doğan (Ecarix), Ankara. İletişim: alpdo77@hotmail.com</p><h2>2. İşlenen Veriler</h2><p>Şirket adı (ad-soyad), e-posta adresi, şifre (şifrelenmiş olarak saklanır), oyun içi işlem ve portföy verileri, oturum kayıtları ve bildirim gönderimi için cihaz bildirim kimliği (Android cihazlarda Google Firebase Cloud Messaging, iPhone cihazlarda Apple Push Notification service). E-posta adresiniz, üyelik ve şifre sıfırlama doğrulama kodlarını göndermek için de kullanılır. Uygulamada reklam gösterildiği için cihazınızın reklam kimliği ve genel cihaz bilgileri Google AdMob tarafından işlenir.</p><h2>3. Amaç</h2><p>Hesap oluşturma, kimlik doğrulama, oyunun sunulması, hesap güvenliği, bildirimlerin iletilmesi ve taleplerin yanıtlanması.</p><h2>4. Sanal Varlıklar</h2><p>Oyundaki tüm para ve varlıklar sanaldır, gerçek karşılığı yoktur, nakde çevrilemez.</p><h2>5. Aktarım</h2><p>Veriler yasal zorunluluk dışında üçüncü kişilerle paylaşılmaz. Sunucu barındırma, e-posta gönderimi ve bildirim servisleri (Google, Apple) yalnızca hizmetin sunulması için gerekli veriyi işler. Uygulamada Google AdMob ile reklam gösterilir; reklam kimliği ve cihaz bilgileri bu amaçla Google ile paylaşılır. iPhone’da reklam için izleme izninizi (App Tracking Transparency), Avrupa Birliği ve Birleşik Krallık’ta ise onay formunu (Google UMP) sizden isteriz; izin vermezseniz kişiselleştirilmemiş reklam gösterilir veya reklam gösterilmez. Google’ın verileri nasıl kullandığı için: <a href="https://policies.google.com/technologies/partner-sites">policies.google.com/technologies/partner-sites</a></p><h2>6. Saklama ve Silme</h2><p>Veriler hesap açık olduğu sürece saklanır. Hesabınızı uygulama içinden silebilirsiniz; ayrıntılar için: <a href="/hesap-silme">/hesap-silme</a></p><h2>7. Haklarınız (KVKK m.11)</h2><p>Verilerinizin işlenip işlenmediğini öğrenme, düzeltme, silme ve itiraz haklarına sahipsiniz. Başvuru: alpdo77@hotmail.com (en geç 30 gün içinde yanıtlanır).</p><h2>8. Yaş</h2><p>Uygulama 18 yaş ve üzeri kullanıcılar içindir.</p>' + SAYFA_SONU);
});

app.get('/hesap-silme', (req, res) => {
  res.send(SAYFA_BASI + '<h1>Ecarix Hesap ve Veri Silme</h1><p><b>Uygulama içinden:</b> Ana ekranın sağ üstündeki kişi simgesine (👤) dokunun, <b>Hesabı Sil</b> düğmesini seçin ve şifrenizi girerek onaylayın. Hesabınız ve tüm verileriniz (şirket adı, e-posta, portföy, ilanlar, bildirimler, giriş kayıtları) anında kalıcı olarak silinir.</p><p>Uygulamaya erişemiyorsanız, kayıtlı e-posta adresinizden <b>alpdo77@hotmail.com</b> adresine "Hesap Silme Talebi" konulu bir e-posta gönderin. Talebiniz en geç 30 gün içinde işleme alınır.</p><p>Silme sonrası geri alma mümkün değildir. <a href="/gizlilik-politikasi">Gizlilik Politikası</a></p>' + SAYFA_SONU);
});

// --- 📢 REKLAM AYARI (Google AdMob) ---
// Render ortam değişkenleri (hepsi isteğe bağlı):
//   ADMOB_ANDROID_BANNER / ADMOB_IOS_BANNER : gerçek banner reklam birimi kimlikleri (ca-app-pub-...../.....)
//   ADMOB_ANDROID_ODULLU / ADMOB_IOS_ODULLU : gerçek ÖDÜLLÜ reklam birimi kimlikleri
//   ADMOB_TEST=1        : Google'ın örnek TEST reklamları (sadece deneme için, yayında kapalı olmalı)
//   REKLAM_KAPALI=1     : reklamları anında kapatır
//   REKLAM_OFSET_ANDROID / REKLAM_OFSET_IOS : reklamın yukarı/aşağı kayma ince ayarı (piksel, eksi olabilir)
//   REKLAM_IOS_MARGIN_GUVENLI_ALANDAN=1 : iPhone'da banner yuvadan çentik payı kadar YUKARIDA çıkıyorsa değil, AŞAĞIDA çıkıyorsa 1 yapın (varsayılan 0)
//   ADMOB_PUB_ID        : yayıncı kimliği (pub-....); /app-ads.txt için
const ADMOB_TEST_BIRIMLERI = {
    android: { banner: 'ca-app-pub-3940256099942544/6300978111', odullu: 'ca-app-pub-3940256099942544/5224354917' },
    ios: { banner: 'ca-app-pub-3940256099942544/2934735716', odullu: 'ca-app-pub-3940256099942544/1712485313' }
};
function reklamAyariniAl() {
    if (process.env.REKLAM_KAPALI === '1') return { aktif: false };
    const gecerli = v => /^ca-app-pub-\d{10,20}\/\d{5,20}$/.test(String(v || '').trim());
    const test = process.env.ADMOB_TEST === '1';
    const al = (ortam, platform, tip) => test ? ADMOB_TEST_BIRIMLERI[platform][tip] : (gecerli(process.env[ortam]) ? String(process.env[ortam]).trim() : null);
    const android = { banner: al('ADMOB_ANDROID_BANNER', 'android', 'banner'), odullu: al('ADMOB_ANDROID_ODULLU', 'android', 'odullu') };
    const ios = { banner: al('ADMOB_IOS_BANNER', 'ios', 'banner'), odullu: al('ADMOB_IOS_ODULLU', 'ios', 'odullu') };
    const sayi = v => { const n = Number(v); return Number.isFinite(n) ? Math.max(-300, Math.min(300, Math.round(n))) : 0; };
    return { aktif: !!(android.banner || android.odullu || ios.banner || ios.odullu), test, android, ios,
             ofsetAndroid: sayi(process.env.REKLAM_OFSET_ANDROID), ofsetIos: sayi(process.env.REKLAM_OFSET_IOS),
             iosMarginGuvenliAlandan: process.env.REKLAM_IOS_MARGIN_GUVENLI_ALANDAN === '1' };
}
app.get('/api/reklam-ayar', (req, res) => res.json(reklamAyariniAl()));
// AdMob'un "uygulamanın yayıncısı doğrulansın" istediği dosya (Google'ın sabit sertifika kimliğiyle)
app.get('/app-ads.txt', (req, res) => {
    const pub = String(process.env.ADMOB_PUB_ID || '').trim();
    if (!/^pub-\d{10,20}$/.test(pub)) return res.status(404).type('text/plain').send('Not found');
    res.type('text/plain').send(`google.com, ${pub}, DIRECT, f08c47fec0942fa0\n`);
});

app.get('/destek', (req, res) => {
  res.send(SAYFA_BASI + '<h1>Ecarix Destek</h1><p>Sorun, öneri ve hesap talepleriniz için: <b>alpdo77@hotmail.com</b> (genellikle birkaç gün içinde yanıtlanır).</p><h2>Sık sorulanlar</h2><p><b>Şifremi unuttum:</b> Giriş ekranındaki "Şifremi Unuttum" bağlantısını kullanın; doğrulama kodu e-postanıza gönderilir (gelmezse gereksiz/spam klasörüne bakın).</p><p><b>Bildirimler gelmiyor:</b> Telefon ayarlarından Ecarix bildirimlerinin açık olduğunu ve uygulamada kişi simgesi (👤) menüsünde bildirimlerin açık olduğunu kontrol edin.</p><p><b>Hesabımı silmek istiyorum:</b> <a href="/hesap-silme">Hesap silme sayfası</a></p><p><b>Oyundaki paralar gerçek mi?</b> Hayır. Tüm para ve varlıklar sanaldır, gerçek bir karşılığı yoktur.</p><p><a href="/gizlilik-politikasi">Gizlilik Politikası</a></p>' + SAYFA_SONU);
});

// Ana oyun veritabanı (better-sqlite3 senkron yapısı)

const veriKlasoru = fs.existsSync('/data') ? '/data' : '.';
const db = new Database(`${veriKlasoru}/database.db`);
console.log("SQLite veritabanına başarıyla bağlanıldı."); 
// İsteğe bağlı hızlandırma: Render'da SQLITE_WAL=1 ortam değişkeni verilirse yazma hızı artar.
// DİKKAT: yedekleme betiği veritabanı dosyasını doğrudan kopyalıyorsa önce onun WAL ile uyumlu olduğundan emin olun.
if (process.env.SQLITE_WAL === '1') { db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); console.log('[performans] SQLite WAL modu açık'); }

const bots = require('./bots');
bots.baslat(db);
function ayarOku() {
  const k = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
  return k ? JSON.parse(k.ayarlar) : {};
}

function adNormalle(s) {
    return String(s || '').toLocaleUpperCase('tr-TR').replace(/\s+/g, ' ').trim().replace(/\s+A\.?Ş\.?$/, '').trim();
}

// 'kullanici' | 'bot' | null döner
function adKullanimda(ad, haricId) {
    const n = adNormalle(ad);
    if (!n) return null;
    const satirlar = db.prepare(`SELECT id, adsoyad FROM kullanicilar`).all();
    if (satirlar.some(r => r.id !== haricId && adNormalle(r.adsoyad) === n)) return 'kullanici';
    if (bots.isimler().some(x => adNormalle(x) === n)) return 'bot';
    return null;
}

setInterval(() => {
  try { bots.dongu(db, ayarOku()); } catch (e) { console.error('Bot döngüsü:', e.message); }
}, 1000);
let _botCache = {};
function botOnbellek(anahtar, uret, ttl) {
    const c = _botCache[anahtar];
    if (c && Date.now() - c.zaman < ttl) return c.veri;
    const v = uret();
    _botCache[anahtar] = { zaman: Date.now(), veri: v };
    return v;
}
app.get('/api/botlar', (req, res) =>
  res.json({ basari: true, botlar: botOnbellek('botlar', () => bots.liste(ayarOku().satisFiyatlari || {}), 10000) }));
app.get('/api/bot-ilanlar', (req, res) =>
  res.json({ basari: true, ilanlar: botOnbellek('ilanlar', () => bots.ilanlar(ayarOku().satisFiyatlari || {}), 3000) }));
// Oturumları çakışmayı önlemek için ayrı bir veritabanında (sessions.db) saklıyoruz
if (!process.env.SESSION_SECRET) console.log('[güvenlik] UYARI: SESSION_SECRET ortam değişkeni tanımlı değil! Render > Environment bölümüne uzun rastgele bir değer ekleyin.');
app.use(session({
    store: new SQLiteStore({
        db: 'sessions.db',
        dir: veriKlasoru
    }),
    secret: process.env.SESSION_SECRET || 'cok-gizli-bir-anahtar-2026',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, sameSite: (process.env.COOKIE_SAMESITE === 'lax' ? 'lax' : 'none'), secure: true }
}));

db.prepare(`CREATE TABLE IF NOT EXISTS kullanicilar (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kadi TEXT UNIQUE,
    email TEXT UNIQUE,
    sifre TEXT,
    adsoyad TEXT UNIQUE,
    portfoy TEXT,
    son_guncelleme INTEGER,
    tarih DATETIME DEFAULT CURRENT_TIMESTAMP
)`).run();

// Sütun eksikse otomatik ekleme güvenliği
try {
    db.prepare(`ALTER TABLE kullanicilar ADD COLUMN son_guncelleme INTEGER`).run();
} catch (e) {
    // Sütun zaten varsa hata verir, yoksayabiliriz
}

try { db.prepare(`ALTER TABLE kullanicilar ADD COLUMN sozlesme_onay_tarihi TEXT`).run(); } catch (e) {}
try { db.prepare(`ALTER TABLE kullanicilar ADD COLUMN sozlesme_versiyon TEXT`).run(); } catch (e) {}

// --- 🌟 MERKEZİ AYARLAR TABLOSU ---
db.prepare(`CREATE TABLE IF NOT EXISTS oyun_ayarlari (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ayarlar TEXT
)`).run();

// Sadece tablo tamamen boşsa varsayılanları ekle, asla mevcut verinin üzerine yazma
const ayarSayisi = db.prepare(`SELECT COUNT(*) as sayi FROM oyun_ayarlari`).get();
if (ayarSayisi.sayi === 0) {
    const varsayilanAyarlar = {
        gunlukGelir: 800000,
        konutKiraGeliri: 200000,
        kazancTablosu: {
            "Bayi": 300000,
            "Otel": 4000000,
            "Fabrika": 1500000,
            "Hastane": 2500000,
            "Özel Okul": 600000,
            "AVM": 3000000,
            "Hipermarket": 700000
        },
        kurlar: { 
            dolar: { alis: 50.00, satis: 49.00 },
            euro:  { alis: 55.00, satis: 54.00 },
            altin: { alis: 6100,  satis: 6000 }
        },
        faizOranlari: {
            vadeliGunluk: 0.02,  
            yatirimKredisiYuzde: 5,    
            krediKatsayi: 1.05,        
            ilanKredisiYuzde: 5,        
            ilanKrediKatsayi: 1.05      
        },
        satisFiyatlari: {
            'Otel': 1000000000,
            'Fabrika': 425000000,
            'Hastane': 650000000,
            'Özel Okul': 150000000,
            'Konut': 12000000,
            'AVM': 750000000,
            'Hipermarket': 200000000,
            'Konut Arsası': 100000000,
            'Fabrika Arsası': 300000000,
            'Otel Arsası': 400000000,
            'Hastane Arsası': 150000000,
            'Özel Okul Arsası': 50000000,
            'AVM Arsası': 450000000,
            'Hipermarket Arsası': 125000000
        },
        yatirimMaliyetleri: {
            "Bayi": 25000000,
            "Otel": 600000000,
            "Fabrika": 125000000,
            "Hastane": 500000000,
            "Özel Okul": 100000000,
            "Konut": 250000000,
            "AVM": 300000000,
            "Hipermarket": 75000000
        },
        odemeProgrami: [
            { saat: 10, dakika: 0 },
            { saat: 13, dakika: 0 },
            { saat: 16, dakika: 0 },
            { saat: 19, dakika: 0 }
        ],
        GLOBAL_BEKLEME_SURESI: 3 * 24 * 60 * 60 * 1000,
        sureler: {
            faizSuresi: 86400000,
            taksitSuresi: 86400000,
            kiraSuresi: 86400000,
            sirketKazancSuresi: 86400000,
            botHizi: 8000,
            botIlanHizi: 15000,
            maksimumIlanSiniri: 3,
            insaatSuresiBayi: 3 * 86400000,
            insaatSuresiDiger: 12 * 86400000
        }
    };
    // INSERT OR IGNORE kullanarak mevcut verinin ezilmesini kesin olarak önlüyoruz
    db.prepare(`INSERT OR IGNORE INTO oyun_ayarlari (id, ayarlar) VALUES (1, ?)`).run(JSON.stringify(varsayilanAyarlar));
}

db.prepare(`CREATE TABLE IF NOT EXISTS ilanlar (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER,
    satici_adsoyad TEXT,
    ilan_tipi TEXT,
    fiyat REAL,
    detaylar TEXT,
    tarih DATETIME DEFAULT CURRENT_TIMESTAMP
)`).run();
db.prepare(`CREATE INDEX IF NOT EXISTS idx_ilanlar_kullanici ON ilanlar(kullanici_id)`).run();
// --- 👑 ADMIN YETKİSİ ---
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'alpdo77@hotmail.com';

function adminMi(req) {
    return !!(req.session && req.session.kullanici && req.session.kullanici.kadi &&
        String(req.session.kullanici.kadi).trim().toLowerCase() === ADMIN_EMAIL);
}
function adminZorunlu(req, res, next) {
    if (!adminMi(req)) return res.status(403).json({ basari: false, mesaj: 'Yetkiniz yok!' });
    next();
}

// --- 📊 GİRİŞ / OTURUM KAYITLARI ---
db.prepare(`CREATE TABLE IF NOT EXISTS giris_kayitlari (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER,
    giris_tarihi INTEGER,
    son_aktif INTEGER,
    cikis_tarihi INTEGER
)`).run();
db.prepare(`CREATE INDEX IF NOT EXISTS idx_giris_kullanici ON giris_kayitlari(kullanici_id)`).run();
// Kullanıcı aktifken oturum kaydını açar / günceller
const _aktifYazim = new Map();   // giriş kaydı -> son veritabanı yazma zamanı
function aktiviteIsle(req) {
    try {
        if (!req.session || !req.session.kullanici) return;
        const uid = req.session.kullanici.id;
        const simdi = Date.now();
        const kid = req.session.girisKayitId;
        // Her istekte (12 sn'de bir) diske yazmak yerine dakikada en fazla bir kez yaz
        const sonYazim = kid ? _aktifYazim.get(kid) : null;
        if (sonYazim && simdi - sonYazim < 60000) return;
        if (_aktifYazim.size > 5000) _aktifYazim.clear();
        const satir = kid ? db.prepare(`SELECT id, son_aktif, cikis_tarihi FROM giris_kayitlari WHERE id = ?`).get(kid) : null;

        if (!satir || satir.cikis_tarihi || (simdi - satir.son_aktif) > 10 * 60 * 1000) {
            const r = db.prepare(`INSERT INTO giris_kayitlari (kullanici_id, giris_tarihi, son_aktif) VALUES (?, ?, ?)`).run(uid, simdi, simdi);
            req.session.girisKayitId = r.lastInsertRowid;
            _aktifYazim.set(r.lastInsertRowid, simdi);
        } else {
            db.prepare(`UPDATE giris_kayitlari SET son_aktif = ? WHERE id = ?`).run(simdi, kid);
            _aktifYazim.set(kid, simdi);
        }
    } catch (e) { /* kayıt hatası oyunu bozmasın */ }
}

// --- 🌟 ÇEVRİMİÇİ / ÇEVRİMDIŞI AKILLI EKONOMİ MOTORU (TAM KAPSAMLI) ---
function kullaniciEkonomisiniIslet(userRow, ayarlar, kurlar) {
    if (!userRow || !userRow.portfoy) return null;

    let portfoy;
    try {
        portfoy = JSON.parse(userRow.portfoy);
    } catch (e) {
        return null;
    }

    const simdi = Date.now();
    let sonGuncelleme = (userRow.son_guncelleme && !isNaN(userRow.son_guncelleme)) ? Number(userRow.son_guncelleme) : simdi;
    if (sonGuncelleme > simdi) {
        console.error(`[ZAMAN DÜZELTİLDİ] Kullanıcı ID ${userRow.id}: son_guncelleme gelecekteydi, şimdiye çekildi.`);
        sonGuncelleme = simdi;
        db.prepare(`UPDATE kullanicilar SET son_guncelleme = ? WHERE id = ?`).run(simdi, userRow.id);
    }
    if (!userRow.son_guncelleme) {
        db.prepare(`UPDATE kullanicilar SET son_guncelleme = ? WHERE id = ?`).run(simdi, userRow.id);
        return portfoy;
    }

    const gecenSure = simdi - sonGuncelleme;
    if (gecenSure < 5000) return portfoy; // 5 saniyeden kısa süreleri pas geç

    const sureler = ayarlar.sureler || {};
    const kiraPeriyodu = sureler.kiraSuresi || 86400000;    // 24 Saat (veya ayarlanan)
    const faizPeriyodu = sureler.faizSuresi || 86400000;    // Vadeli faiz periyodu
    const taksitPeriyodu = sureler.taksitSuresi || 86400000; // Kredi taksit periyodu
    const sirketKazancPeriyodu = sureler.sirketKazancSuresi || 86400000;
    const kazancTablosu = ayarlar.kazancTablosu || {};
    const faizOranlari = ayarlar.faizOranlari || { vadeliGunluk: 0.02, krediKatsayi: 1.25 };
    const satisFiyatlari = ayarlar.satisFiyatlari || {};

    let degisiklikOldu = false;

 // --- 1. KONUT KİRA GELİRİ (SADECE KONUT — tesis gelirleri elle tahsil edilir!) ---
    const kiraPeriyotSayisi = Math.floor(gecenSure / kiraPeriyodu);
    if (kiraPeriyotSayisi > 0) {
        let toplamEklenenGelir = 0;

        if (ayarlar.konutKiraGeliri > 0 && portfoy.varliklar) {
            portfoy.varliklar.forEach(v => {
                if (v && v.durum === 'sahip' && v.isim === 'Konut') {
                    toplamEklenenGelir += (ayarlar.konutKiraGeliri * kiraPeriyotSayisi);
                }
            });
        }

        if (toplamEklenenGelir > 0) {
            let mevcutNakit = portfoy.nakit !== undefined ? Number(portfoy.nakit) : (portfoy.para !== undefined ? Number(portfoy.para) : 0);
            mevcutNakit += toplamEklenenGelir;
            portfoy.nakit = mevcutNakit;
            portfoy.para = mevcutNakit;
            degisiklikOldu = true;
        }
    }

    // --- 2. ŞİRKET GÜNLÜK (SABİT) GELİRİ ---
    const sirketKazancPeriyotSayisi = Math.floor(gecenSure / sirketKazancPeriyodu);
    if (sirketKazancPeriyotSayisi > 0 && ayarlar.gunlukGelir > 0) {
        let mevcutNakit = portfoy.nakit !== undefined ? Number(portfoy.nakit) : (portfoy.para !== undefined ? Number(portfoy.para) : 0);
        mevcutNakit += (ayarlar.gunlukGelir * sirketKazancPeriyotSayisi);
        portfoy.nakit = mevcutNakit;
        portfoy.para = mevcutNakit;
        degisiklikOldu = true;
    }

    // --- 2. VADELİ HESAP / FAİZ GELİRLERİ ---
    const faizPeriyotSayisi = Math.floor(gecenSure / faizPeriyodu);
    let vadeliDeger = portfoy.vadeli !== undefined ? Number(portfoy.vadeli) : (portfoy.vadeliHesap !== undefined ? Number(portfoy.vadeliHesap) : 0);
    
    if (faizPeriyotSayisi > 0 && vadeliDeger > 0) {
        let gunlukFaizOrani = faizOranlari.vadeliGunluk !== undefined ? Number(faizOranlari.vadeliGunluk) : 0.02;
        let toplamFaizGetirisi = 0;
        let anapara = vadeliDeger;
        
        for (let i = 0; i < faizPeriyotSayisi; i++) {
            toplamFaizGetirisi += (anapara * gunlukFaizOrani);
        }

        if (toplamFaizGetirisi > 0) {
            let yeniVadeli = anapara + toplamFaizGetirisi;
            portfoy.vadeli = yeniVadeli;
            portfoy.vadeliHesap = yeniVadeli;
            pushKuyrugaEkle(userRow.id, 'faiz', 'Vadeli hesap faizi işledi 💸', `Vadeli hesabınıza ${Math.round(toplamFaizGetirisi).toLocaleString('tr-TR')} faiz eklendi. Bakiye: ${Math.round(yeniVadeli).toLocaleString('tr-TR')}`);
            degisiklikOldu = true;
        }
    }

    // --- 3. KREDİ TAKSİTLERİ VE İCRA KONTROLÜ (Normal periyodik akış) ---
    const taksitPeriyotSayisi = Math.floor(gecenSure / taksitPeriyodu);
    let odenenTaksitToplam = 0, odenenTaksitSayisi = 0, kapananKrediSayisi = 0;
    if (taksitPeriyotSayisi > 0 && portfoy.krediler && Array.isArray(portfoy.krediler) && portfoy.krediler.length > 0) {
        
        for (let adim = 0; adim < taksitPeriyotSayisi; adim++) {
            portfoy.krediler.forEach(kr => {
                if (!kr || kr.kalanBorc <= 0) return;

                // --- 🌟 TAKSİT BİLGİSİ DÜZELTİLDİ ---
                // Frontend'den gelen 'kr.taksit' değeri önceliklidir.
                let taksitMiktari = kr.taksit !== undefined ? kr.taksit : kr.taksitTutu;

// Eğer icradan kalan borçsa taksit YOKTUR, direkt 0'dır. Yeniden hesaplanmaz!
if (kr.icradanKalanBorc) {
    taksitMiktari = 0;
    kr.taksit = 0;
} else if (!taksitMiktari) {
    taksitMiktari = (kr.kalanBorc / 48) * (faizOranlari.krediKatsayi || 1.25);
    kr.taksit = taksitMiktari; 
}
                
                if (typeof kr.ustUsteOdenmeyen !== 'number') {
                    kr.ustUsteOdenmeyen = 0;
                }

                let mevcutNakit = portfoy.nakit !== undefined ? Number(portfoy.nakit) : (portfoy.para !== undefined ? Number(portfoy.para) : 0);

                // Nakit yetmiyorsa alternatif hesapları (Dolar, Euro, Altın, Vadeli) sırayla bozdur
                if (mevcutNakit < taksitMiktari) {
                    let eksikTutar = taksitMiktari - mevcutNakit;

                    // 1. Dolar Bozdur
                    if (eksikTutar > 0 && portfoy.dolar > 0) {
                        let dolarSatis = (kurlar && kurlar.dolar) ? kurlar.dolar.satis : 49;
                        let dolarTl = portfoy.dolar * dolarSatis;
                        if (dolarTl >= eksikTutar) {
                            portfoy.dolar -= (eksikTutar / dolarSatis);
                            mevcutNakit += eksikTutar;
                            eksikTutar = 0;
                        } else {
                            mevcutNakit += dolarTl;
                            eksikTutar -= dolarTl;
                            portfoy.dolar = 0;
                        }
                    }

                    // 2. Euro Bozdur
                    if (eksikTutar > 0 && portfoy.euro > 0) {
                        let euroSatis = (kurlar && kurlar.euro) ? kurlar.euro.satis : 54;
                        let euroTl = portfoy.euro * euroSatis;
                        if (euroTl >= eksikTutar) {
                            portfoy.euro -= (eksikTutar / euroSatis);
                            mevcutNakit += eksikTutar;
                            eksikTutar = 0;
                        } else {
                            mevcutNakit += euroTl;
                            eksikTutar -= euroTl;
                            portfoy.euro = 0;
                        }
                    }

                    // 3. Altın Bozdur
                    if (eksikTutar > 0 && portfoy.altin > 0) {
                        let altinSatis = (kurlar && kurlar.altin) ? kurlar.altin.satis : 6000;
                        let altinTl = portfoy.altin * altinSatis;
                        if (altinTl >= eksikTutar) {
                            portfoy.altin -= (eksikTutar / altinSatis);
                            mevcutNakit += eksikTutar;
                            eksikTutar = 0;
                        } else {
                            mevcutNakit += altinTl;
                            eksikTutar -= altinTl;
                            portfoy.altin = 0;
                        }
                    }

                    // 4. Vadeli Hesaptan Çek
                    let guncelVadeli = portfoy.vadeli !== undefined ? Number(portfoy.vadeli) : (portfoy.vadeliHesap !== undefined ? Number(portfoy.vadeliHesap) : 0);
                    if (eksikTutar > 0 && guncelVadeli > 0) {
                        let cekilecek = Math.min(eksikTutar, guncelVadeli);
                        guncelVadeli -= cekilecek;
                        mevcutNakit += cekilecek;
                        eksikTutar -= cekilecek;
                        
                        portfoy.vadeli = guncelVadeli;
                        portfoy.vadeliHesap = guncelVadeli;
                    }

                    portfoy.nakit = mevcutNakit;
                    portfoy.para = mevcutNakit;
                }

                // Nihai Nakit Kontrolü: Taksit ödenebiliyor mu?
                if (portfoy.nakit >= taksitMiktari) {
                    portfoy.nakit -= taksitMiktari;
                    portfoy.para = portfoy.nakit;
                    kr.kalanBorc -= taksitMiktari; 
                    if (kr.kalanBorc < 0) kr.kalanBorc = 0;
                    kr.ustUsteOdenmeyen = 0;
                    odenenTaksitToplam += taksitMiktari;
                    odenenTaksitSayisi++;
                    if (kr.kalanBorc === 0) kapananKrediSayisi++;

                    // Borç bittiyse blokesini kaldır
                    if (kr.kalanBorc === 0 && portfoy.varliklar) {
                        let ilgiliVarlik = portfoy.varliklar.find(v => v && v.krediID && kr.id && String(v.krediID) === String(kr.id));
                        if (ilgiliVarlik) {
                            ilgiliVarlik.bloke = false;
                            ilgiliVarlik.krediID = null;
                        }
                    }
                } else {
                    // Nakit yetmedi, ödenmedi sayılır
                    kr.ustUsteOdenmeyen++;
                    pushKuyrugaEkle(userRow.id, 'taksit', 'Kredi taksidi ödenemedi ⚠️', `${kr.isim || 'Kredi'} taksidi ödenemedi (${kr.ustUsteOdenmeyen}/3). 3 taksit ödenmezse icra başlar!`);

                    // 3 Dönem üst üste ödenmediyse İCRA (Varlığa el koyma)
                    if (kr.ustUsteOdenmeyen >= 3 && portfoy.varliklar) {
                        icraUygula(portfoy, kr, satisFiyatlari, faizOranlari);
                        pushKuyrugaEkle(userRow.id, 'icra', 'İcra işlemi 🚨', `Taksitler 3 kez ödenmediği için kredinize bağlı varlıklar icradan satıldı. Mali Tablo'yu kontrol edin.`);
                    }
                }
                degisiklikOldu = true;
            });

            portfoy.krediler = portfoy.krediler.filter(kr => kr && (kr.kalanBorc > 0 || !kr.silinecek));
        }
    }

    // Ödenen taksitler için tek bir bildirim (çevrimdışı geçen günler toplanır)
    if (odenenTaksitSayisi > 0) {
        const kalanToplam = (portfoy.krediler || []).reduce((t, k) => t + (k.kalanBorc || 0), 0);
        const f = x => Math.round(x).toLocaleString('tr-TR');
        pushKuyrugaEkle(userRow.id, 'taksit-odendi', 'Kredi taksidi ödendi ✅',
            `${odenenTaksitSayisi > 1 ? odenenTaksitSayisi + ' taksit' : 'Taksit'} toplam ${f(odenenTaksitToplam)} ödendi. Kalan toplam borç: ${f(kalanToplam)}` +
            (kapananKrediSayisi > 0 ? ` 🎉 ${kapananKrediSayisi} kredi tamamen kapandı!` : ''));
    }

    // --- 🌟 4. İCRA SONRASI KALAN BAKİYE BORÇLAR İÇİN ANLIK KAPATMA (DÜZELTİLDİ) ---
    // Artık kafasına göre kredi silmeyecek. SADECE icradanKalanBorc bayrağı TRUE ise çalışacak.
    if (portfoy.krediler && Array.isArray(portfoy.krediler) && portfoy.krediler.length > 0) {
        portfoy.krediler.forEach(kr => {
            if (kr && kr.kalanBorc > 0 && portfoy.nakit > 0 && kr.icradanKalanBorc === true) {
                let odenen = Math.min(portfoy.nakit, kr.kalanBorc);
                portfoy.nakit -= odenen;
                portfoy.para = portfoy.nakit;
                kr.kalanBorc -= odenen;
                degisiklikOldu = true;
            }
        });
        portfoy.krediler = portfoy.krediler.filter(kr => kr && kr.kalanBorc > 0);
    }
if (krediGrupBlokeDengele(portfoy, faizOranlari) > 0) degisiklikOldu = true;
// Genel borç ve taksit özet alanlarını güncelle
if (portfoy.krediler && Array.isArray(portfoy.krediler)) {
    portfoy.kredi = portfoy.krediler.reduce((toplam, kr) => toplam + (kr.kalanBorc || 0), 0);
    
    // 🌟 İcradan kalan borçların taksitleri kesinlikle 0 sayılır, toplama katılmaz
    portfoy.taksit = portfoy.krediler.reduce((toplam, kr) => {
        if (kr.icradanKalanBorc) return toplam;
        return toplam + (kr.taksit || kr.taksitTutu || 0);
    }, 0);
} else {
    portfoy.kredi = 0;
    portfoy.taksit = 0;
    portfoy.krediler = [];
    degisiklikOldu = true; // 🌟 Eklendi
}

// 0.01'den küçük küsuratları da kapsayacak şekilde güvenli sıfırlama
if (portfoy.kredi < 0.01) {
    portfoy.kredi = 0;
    portfoy.taksit = 0;
    portfoy.krediler = [];
    degisiklikOldu = true; // 🌟 BURASI HAYATİ: Veritabanına "borç bitti, güncelle" komutunu gönderir!
}

    // 🌟 KESİN ÇÖZÜM: Toplam borç 0 ise (veya kredi kalmadıysa) sunucu tarafında 
    // ID bağına bakılmaksızın tüm varlıkların blokesini ve kredi bağlantısını temizle!
    if (portfoy.kredi < 0.01 && portfoy.varliklar && Array.isArray(portfoy.varliklar)) {
    portfoy.kredi = 0; // Küsuratı tamamen sıfırla
    portfoy.varliklar.forEach(v => {
        if (v && v.bloke) {
            v.bloke = false;
            v.krediID = null;
            degisiklikOldu = true;
        }
    });
}

    // Yeni son güncelleme zamanını hesaplanan periyotlar üzerinden ileri taşı
    const tuketilenPeriyot = Math.max(kiraPeriyotSayisi, sirketKazancPeriyotSayisi, faizPeriyotSayisi, taksitPeriyotSayisi);
    const bazSureMs = Math.min(kiraPeriyodu, sirketKazancPeriyodu, faizPeriyodu, taksitPeriyodu);
    
    let yeniSonGuncelleme = sonGuncelleme;
    if (tuketilenPeriyot > 0) {
        yeniSonGuncelleme += (tuketilenPeriyot * bazSureMs);
    }

    if (degisiklikOldu || tuketilenPeriyot > 0) {
        db.prepare(`UPDATE kullanicilar SET portfoy = ?, son_guncelleme = ? WHERE id = ?`).run(
            JSON.stringify(portfoy),
            yeniSonGuncelleme,
            userRow.id
        );
    }

    return portfoy;
}
setInterval(() => {
    try {
        const ayarKaydi = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
        if (!ayarKaydi) return;
        const ayarlar = JSON.parse(ayarKaydi.ayarlar);

        // Canlı kurları veritabanından çekiyoruz
       const kurlar = ayarlar.kurlar || { dolar: { satis: 49 }, euro: { satis: 54 }, altin: { satis: 6000 } };

        const yediGunOnce = Date.now() - (7 * 24 * 60 * 60 * 1000);
        const kullanicilar = db.prepare(
            `SELECT id, portfoy, son_guncelleme FROM kullanicilar WHERE son_guncelleme > ?`
        ).all(yediGunOnce);
        
        // Her kullanıcıyı kendi bağımsız transaction ve try-catch bloğuna alıyoruz
        kullanicilar.forEach(user => {
            try {
                const userTransaction = db.transaction(() => {
                    kullaniciEkonomisiniIslet(user, ayarlar, kurlar);
                });
                userTransaction();
            } catch (userErr) {
                console.error(`Kullanıcı ID ${user.id} ekonomi işletilirken hata oluştu:`, userErr.message);
                // Bu kullanıcı patlasa bile diğer kullanıcıların parası, dövizi, kredisi etkilenmez
            }
        });

    } catch (err) {
        console.error("Arka plan oyun döngüsü genel hata:", err.message);
    }
}, 30000);
db.prepare(`CREATE TABLE IF NOT EXISTS bildirimler (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER,
    mesaj TEXT,
    tarih INTEGER
)`).run();
db.prepare(`CREATE INDEX IF NOT EXISTS idx_bildirim_kullanici ON bildirimler(kullanici_id)`).run();

function bildirimEkle(kullaniciId, mesaj) {
    db.prepare(`INSERT INTO bildirimler (kullanici_id, mesaj, tarih) VALUES (?, ?, ?)`).run(kullaniciId, mesaj, Date.now());
}

function ilanSatisiniSaticiyaUygula(p, ilanTipi, hedefVarlikId, satisFiyati, faizOranlari) {
    const liste = Array.isArray(p.varliklar) ? p.varliklar : [];
    let idx = -1;
    if (hedefVarlikId) idx = liste.findIndex(v => v && String(v.id) === String(hedefVarlikId));
    if (idx === -1) idx = liste.findIndex(v => v && v.isim === ilanTipi && v.durum === 'ilan-aktif');
    if (idx === -1) return null;

    const varlik = liste[idx];
    let nakit = p.nakit !== undefined ? Number(p.nakit) : Number(p.para || 0);
    let krediler = Array.isArray(p.krediler) ? p.krediler : [];
    let dusulenBorc = 0, silinenFaiz = 0, kalanBorc = 0, grup = false;

    const kr = varlik.krediID ? krediler.find(k => k && String(k.id) === String(varlik.krediID)) : null;
    if (kr && (kr.kalanBorc || 0) > 0) {
        const bagliSayi = liste.filter(v => v && v.krediID && String(v.krediID) === String(kr.id)).length;
        const tam = krediErkenKapamaTutari(kr, faizOranlari);

        if (bagliSayi > 1 && !kr.icradanKalanBorc) {
            // Grup kredisi (ör. 30 daire): sadece satılan varlığın payı kapanır, kredi diğerleri için sürer
            grup = true;
            if (!(kr.birim > 0)) { kr.faiz = krediFaiziAl(kr, faizOranlari); kr.birim = tam / bagliSayi; }
            const pay = tam / bagliSayi;
            const odenen = Math.min(satisFiyati, pay);
            silinenFaiz = krediyeAnaparaOde(kr, odenen, faizOranlari);
            dusulenBorc = odenen;
            nakit += satisFiyati - odenen;
        } else {
            silinenFaiz = Math.max(0, kr.kalanBorc - tam);
            if (satisFiyati >= tam) {
                dusulenBorc = tam;
                nakit += satisFiyati - tam;
                krediler = krediler.filter(k => String(k.id) !== String(kr.id));
            } else {
                dusulenBorc = satisFiyati;
                kr.kalanBorc = tam - satisFiyati;
                kr.icradanKalanBorc = true;
                kr.taksit = 0;
                kr.ustUsteOdenmeyen = 0;
                kalanBorc = kr.kalanBorc;
            }
        }
    } else {
        nakit += satisFiyati;
    }

    liste.splice(idx, 1);
    p.varliklar = liste;
    p.nakit = nakit;
    p.para = nakit;

    krediler = krediler.filter(k => k && (k.kalanBorc || 0) > 0.01);
    p.krediler = krediler;
    p.kredi = krediler.reduce((t, k) => t + (k.kalanBorc || 0), 0);
    p.taksit = krediler.reduce((t, k) => t + (k.icradanKalanBorc ? 0 : (k.taksit || k.taksitTutu || 0)), 0);
    if (krediler.length === 0 || p.kredi < 0.01) { p.kredi = 0; p.taksit = 0; p.krediler = []; }

    const aktif = new Set(p.krediler.map(k => String(k.id)));
    p.varliklar.forEach(v => {
        if (v && v.bloke && (!v.krediID || !aktif.has(String(v.krediID)))) { v.bloke = false; v.krediID = null; }
    });
    krediGrupBlokeDengele(p, faizOranlari);

    return { dusulenBorc, silinenFaiz, kalanBorc, grup, netKazanc: Math.max(0, satisFiyati - dusulenBorc) };
}

function ilanSatisMesaji(ilanTipi, satisFiyati, s) {
    const f = x => Math.round(x).toLocaleString('tr-TR');
    let m = `<b>Piyasa Hareketli</b><br><br>Bir yatırımcı, ilanda bekleyen "${ilanTipi}" varlığınızı ${f(satisFiyati)} ödeyerek satın aldı!`;
    if (s.dusulenBorc > 0) {
        m += `<br><br>Kredi borcunuza mahsup edilen: -${f(s.dusulenBorc)}`;
        if (s.grup) m += `<br>(Grup kredisi: sadece bu varlığın payı kapandı, kredi diğer varlıklar için devam ediyor.)`;
        if (s.silinenFaiz > 1) m += `<br>Peşin kapama sayesinde silinen faiz: ${f(s.silinenFaiz)}`;
        if (s.kalanBorc > 1) m += `<br>Satış borcu karşılamadı, kalan <b>${f(s.kalanBorc)}</b> borç olarak bırakıldı.`;
        else m += `<br>Kasanıza eklenen net tutar: ${f(s.netKazanc)}`;
    } else {
        m += `<br>Kasanıza eklenen tutar: ${f(satisFiyati)}`;
    }
    return m;
}
function oyuncuIlanlariniBotlaraSat() {
    const ayar = ayarOku();
    let beklemeMs = Number(ayar.GLOBAL_BEKLEME_SURESI);
    if (isNaN(beklemeMs)) beklemeMs = 3 * 24 * 60 * 60 * 1000;
    const fiyatlar = ayar.satisFiyatlari || {};
    const simdi = Date.now();

    db.prepare(`SELECT * FROM ilanlar`).all().forEach(ilan => {
        try {
            const ilanZamani = ilan.tarih ? Date.parse(String(ilan.tarih).replace(' ', 'T') + 'Z') : NaN;
            if (isNaN(ilanZamani) || (simdi - ilanZamani) < beklemeMs) return;

            let detay = {};
            try { detay = JSON.parse(ilan.detaylar || '{}'); } catch (e) {}
            const satisFiyati = fiyatlar[ilan.ilan_tipi] !== undefined ? Number(fiyatlar[ilan.ilan_tipi]) : Number(ilan.fiyat);

            db.transaction(() => {
                const row = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(ilan.kullanici_id);
                if (!row) { db.prepare(`DELETE FROM ilanlar WHERE id = ?`).run(ilan.id); return; }

                const p = JSON.parse(row.portfoy || '{}');
                const sonuc = ilanSatisiniSaticiyaUygula(p, ilan.ilan_tipi, detay.varlikId, satisFiyati, ayar.faizOranlari);
                if (!sonuc) { db.prepare(`DELETE FROM ilanlar WHERE id = ?`).run(ilan.id); return; }

                db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(p), ilan.kullanici_id);
                db.prepare(`DELETE FROM ilanlar WHERE id = ?`).run(ilan.id);
                bildirimEkle(ilan.kullanici_id, ilanSatisMesaji(ilan.ilan_tipi, satisFiyati, sonuc));
                ilanCacheTemizle();
                pushKuyrugaEkle(ilan.kullanici_id, 'ilan', 'İlanınız satıldı 🎉', `${ilan.ilan_tipi} ${Math.round(satisFiyati).toLocaleString('tr-TR')} bedelle satıldı.`);
                bots.oyuncudanAl(db, ilan.ilan_tipi, satisFiyati, detay.atananKonum);
            })();
        } catch (e) {
            console.error(`İlan ${ilan.id} bota satılırken hata:`, e.message);
        }
    });
}

setInterval(() => {
    try { oyuncuIlanlariniBotlaraSat(); } catch (e) { console.error('Bot satış döngüsü:', e.message); }
}, 15000);

app.get('/api/bildirimler', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        const uid = req.session.kullanici.id;
        const satirlar = db.prepare(`SELECT id, mesaj FROM bildirimler WHERE kullanici_id = ? ORDER BY id ASC LIMIT 20`).all(uid);
        if (satirlar.length) {
            db.prepare(`DELETE FROM bildirimler WHERE id IN (${satirlar.map(() => '?').join(',')})`).run(...satirlar.map(s => s.id));
        }
        res.json({ basari: true, bildirimler: satirlar });
    } catch (e) {
        res.status(500).json({ basari: false, mesaj: e.message });
    }
});

// --- 🔔 BİLDİRİMLER: uygulama içi geçmiş (zil ikonu) + Firebase push ---
db.prepare(`CREATE TABLE IF NOT EXISTS push_tokenlari (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER,
    token TEXT UNIQUE,
    acik INTEGER DEFAULT 1,
    tarih INTEGER
)`).run();
db.prepare(`CREATE INDEX IF NOT EXISTS idx_push_kullanici ON push_tokenlari(kullanici_id)`).run();
try { db.prepare(`ALTER TABLE push_tokenlari ADD COLUMN platform TEXT DEFAULT 'android'`).run(); } catch (e) { /* kolon zaten var */ }
db.prepare(`CREATE TABLE IF NOT EXISTS push_kuyrugu (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER,
    tur TEXT,
    baslik TEXT,
    govde TEXT,
    zaman INTEGER
)`).run();
db.prepare(`CREATE TABLE IF NOT EXISTS push_isaret (anahtar TEXT PRIMARY KEY, zaman INTEGER)`).run();
db.prepare(`CREATE TABLE IF NOT EXISTS bildirim_gecmisi (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER,
    tur TEXT,
    baslik TEXT,
    govde TEXT,
    zaman INTEGER,
    okundu INTEGER DEFAULT 0
)`).run();
db.prepare(`CREATE INDEX IF NOT EXISTS idx_bgecmis_kullanici ON bildirim_gecmisi(kullanici_id)`).run();
try { db.prepare(`ALTER TABLE bildirim_gecmisi ADD COLUMN dis_id TEXT`).run(); } catch (e) { /* sütun zaten var */ }
db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bgecmis_dis ON bildirim_gecmisi(kullanici_id, dis_id) WHERE dis_id IS NOT NULL`).run();

let _fcm = null;
let _sonKuyrukCalisma = 0;
let _sonGecmisTemizlik = 0;

function fcmAl() {
    if (_fcm !== null) return _fcm;
    try {
        const ham = process.env.FIREBASE_SERVICE_ACCOUNT;
        if (!ham) { _fcm = false; console.log('[push] Push kapalı: FIREBASE_SERVICE_ACCOUNT tanımlı değil.'); return _fcm; }
        const admin = require('firebase-admin');
        admin.initializeApp({ credential: admin.credential.cert(JSON.parse(ham)) });
        _fcm = admin.messaging();
        console.log('[push] Firebase push hazır.');
    } catch (e) {
        console.error('[push] Firebase başlatılamadı:', e.message);
        _fcm = false;
    }
    return _fcm;
}

function istanbulSaat(d) { return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Istanbul' }).format(d || new Date())); }
function istanbulDakika(d) { return Number(new Intl.DateTimeFormat('en-GB', { minute: 'numeric', timeZone: 'Europe/Istanbul' }).format(d || new Date())); }
function istanbulGun(d) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(d || new Date()); }
function sessizSaatMi(saat) { const h = (saat === undefined) ? istanbulSaat() : saat; return h >= 23 || h < 8; }

// Bildirimi hem uygulama içi geçmişe (zil) hem de push kuyruğuna ekler
function pushKuyrugaEkle(kullaniciId, tur, baslik, govde) {
    try {
        const simdi = Date.now();
        db.prepare(`INSERT INTO bildirim_gecmisi (kullanici_id, tur, baslik, govde, zaman, okundu) VALUES (?, ?, ?, ?, ?, 0)`).run(kullaniciId, tur, baslik, govde, simdi);
        db.prepare(`INSERT INTO push_kuyrugu (kullanici_id, tur, baslik, govde, zaman) VALUES (?, ?, ?, ?, ?)`).run(kullaniciId, tur, baslik, govde, simdi);
    } catch (e) { console.error('[push] Bildirim kaydedilemedi:', e.message); }
}

function pushMetniBirlestir(liste) {
    if (liste.length === 1) return { baslik: liste[0].baslik, govde: liste[0].govde };
    let govde = liste.slice(0, 3).map(x => x.govde).join(' • ');
    if (liste.length > 3) govde += ' …';
    return { baslik: `Ecarix • ${liste.length} yeni bildirim`, govde };
}

async function pushGonder(tokenlar, baslik, govde, veri) {
    const m = fcmAl();
    if (!m) { console.log('[push] Firebase hazır değil, bildirim telefona gönderilemedi.'); return; }
    if (!tokenlar || tokenlar.length === 0) return;
    for (let i = 0; i < tokenlar.length; i += 500) {
        const parca = tokenlar.slice(i, i + 500);
        try {
            const r = await m.sendEachForMulticast({
                tokens: parca,
                notification: { title: baslik, body: govde },
                data: veri || {},
                android: { priority: 'high' }
            });
            console.log(`[push] "${baslik}" -> başarılı ${r.successCount}, hatalı ${r.failureCount}`);
            r.responses.forEach((x, k) => {
                if (x.success) return;
                const kod = (x.error && x.error.code) || '';
                console.error('[push] hata:', kod, '-', x.error && x.error.message);
                if (/registration-token-not-registered|invalid-registration-token/.test(kod)) {
                    db.prepare(`DELETE FROM push_tokenlari WHERE token = ?`).run(parca[k]);
                }
            });
        } catch (e) { console.error('[push] gönderim istisnası:', e.message); }
    }
}

// --- 🍎 iOS bildirimi: Apple APNs'e doğrudan gönderim (Firebase iOS SDK gerekmez) ---
let _apnsJwt = null, _apnsJwtZaman = 0;
function apnsAyar() {
    const key = process.env.APNS_KEY, keyId = process.env.APNS_KEY_ID, teamId = process.env.APNS_TEAM_ID;
    if (!key || !keyId || !teamId) return null;
    return {
        key: String(key).replace(/\\n/g, '\n'),
        keyId: String(keyId).trim(),
        teamId: String(teamId).trim(),
        topic: process.env.APNS_TOPIC || 'com.ecarix.oyun',
        host: process.env.APNS_HOST || 'https://api.push.apple.com'
    };
}
function apnsJwtAl(a) {
    const simdi = Math.floor(Date.now() / 1000);
    if (_apnsJwt && simdi - _apnsJwtZaman < 40 * 60) return _apnsJwt;   // Apple: 20-60 dk arası yenilenmeli
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const baslik = b64({ alg: 'ES256', kid: a.keyId });
    const govde = b64({ iss: a.teamId, iat: simdi });
    const imza = crypto.sign('sha256', Buffer.from(baslik + '.' + govde), { key: a.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    _apnsJwt = baslik + '.' + govde + '.' + imza;
    _apnsJwtZaman = simdi;
    return _apnsJwt;
}
function apnsGonder(tokenlar, baslik, govde, veri, rozet, sadeceRozet) {
    return new Promise(resolve => {
        const sonuc = { basarili: 0, hatali: 0, sonuclar: [] };
        const a = apnsAyar();
        if (!a) {
            console.log('[push] APNs kapalı: APNS_KEY / APNS_KEY_ID / APNS_TEAM_ID tanımlı değil, iPhone bildirimi gönderilemedi.');
            sonuc.sonuclar.push('APNS ayarı yok');
            return resolve(sonuc);
        }
        if (!tokenlar || tokenlar.length === 0) return resolve(sonuc);
        let jwt;
        try { jwt = apnsJwtAl(a); } catch (e) {
            console.error('[push] APNs anahtarı okunamadı:', e.message);
            sonuc.sonuclar.push('Anahtar okunamadı: ' + e.message);
            return resolve(sonuc);
        }
        // rozet: uygulama ikonunun üstündeki kırmızı sayı. sadeceRozet: bildirim göstermeden sadece sayıyı günceller
        const aps = sadeceRozet ? { badge: rozet } : { alert: { title: baslik, body: govde }, sound: 'default' };
        if (!sadeceRozet && typeof rozet === 'number') aps.badge = rozet;
        const yuk = JSON.stringify(Object.assign({ aps }, veri || {}));
        let istemci;
        try { istemci = http2.connect(a.host); } catch (e) {
            console.error('[push] APNs bağlantısı kurulamadı:', e.message);
            sonuc.sonuclar.push('Bağlantı kurulamadı: ' + e.message);
            return resolve(sonuc);
        }
        let bekleyen = tokenlar.length, bitti = false;
        const bitir = () => {
            if (bitti) return;
            bitti = true;
            try { istemci.close(); } catch (e) {}
            console.log(`[push] iOS "${sadeceRozet ? 'rozet güncelleme' : baslik}" -> başarılı ${sonuc.basarili}, hatalı ${sonuc.hatali}`);
            resolve(sonuc);
        };
        const tamamla = () => { if (--bekleyen <= 0) bitir(); };
        istemci.on('error', e => {
            console.error('[push] APNs bağlantı hatası:', e.message);
            sonuc.hatali += Math.max(bekleyen, 0);
            sonuc.sonuclar.push('Bağlantı hatası: ' + e.message);
            bekleyen = 0;
            bitir();
        });
        istemci.setTimeout(15000, () => { console.error('[push] APNs zaman aşımı'); sonuc.sonuclar.push('Zaman aşımı'); bitir(); });
        tokenlar.forEach(token => {
            const istek = istemci.request({
                ':method': 'POST',
                ':path': '/3/device/' + String(token).toLowerCase(),
                authorization: 'bearer ' + jwt,
                'apns-topic': a.topic,
                'apns-push-type': 'alert',
                'apns-priority': '10',
                'content-type': 'application/json'
            });
            let durum = 0, yanit = '';
            istek.setEncoding('utf8');
            istek.on('response', h => { durum = h[':status']; });
            istek.on('data', d => { yanit += d; });
            istek.on('end', () => {
                if (durum === 200) { sonuc.basarili++; sonuc.sonuclar.push('GİTTİ'); }
                else {
                    sonuc.hatali++;
                    let sebep = '';
                    try { sebep = JSON.parse(yanit).reason || ''; } catch (e) {}
                    sonuc.sonuclar.push(`HATA ${durum} ${sebep}`);
                    console.error('[push] iOS hata:', durum, sebep);
                    if (durum === 410 || /^(BadDeviceToken|Unregistered|DeviceTokenNotForTopic)$/.test(sebep)) {
                        db.prepare(`DELETE FROM push_tokenlari WHERE token = ?`).run(token);
                    }
                }
                tamamla();
            });
            istek.on('error', e => {
                sonuc.hatali++;
                sonuc.sonuclar.push('İstek hatası: ' + e.message);
                console.error('[push] iOS istek hatası:', e.message);
                tamamla();
            });
            istek.end(yuk);
        });
    });
}

// cihazlar: [{ token, platform }]. Android -> FCM, iPhone -> APNs
async function pushGonderHepsi(cihazlar, baslik, govde, veri, rozet) {
    const ios = cihazlar.filter(c => c.platform === 'ios').map(c => c.token);
    const diger = cihazlar.filter(c => c.platform !== 'ios').map(c => c.token);
    if (diger.length) await pushGonder(diger, baslik, govde, veri);
    if (ios.length) await apnsGonder(ios, baslik, govde, veri, rozet);
}

// Kullanıcının iPhone ikonundaki rozeti günceller (bildirim göstermez). Zil okunduğunda ya da temizlendiğinde 0 yapılır.
function apnsRozetiGuncelle(uid, sayi) {
    try {
        if (!apnsAyar()) return;
        const tokenlar = db.prepare(`SELECT token FROM push_tokenlari WHERE kullanici_id = ? AND platform = 'ios'`).all(uid).map(r => r.token);
        if (tokenlar.length === 0) return;
        apnsGonder(tokenlar, '', '', {}, sayi, true);
    } catch (e) { console.error('[push] rozet güncellenemedi:', e.message); }
}

// Kuyruktaki bildirimleri telefonlara gönderir. 23:00-08:00 arası bekletir, aynı kişiye birden fazla varsa tek bildirimde birleştirir.
async function pushKuyrugunuBosalt() {
    _sonKuyrukCalisma = Date.now();
    if (Date.now() - _sonGecmisTemizlik > 60 * 60 * 1000) {
        _sonGecmisTemizlik = Date.now();
        db.prepare(`DELETE FROM bildirim_gecmisi WHERE zaman < ?`).run(Date.now() - 14 * 24 * 60 * 60 * 1000);
    }
    if (sessizSaatMi()) return;
    db.prepare(`DELETE FROM push_kuyrugu WHERE zaman < ?`).run(Date.now() - 12 * 60 * 60 * 1000);
    const satirlar = db.prepare(`SELECT * FROM push_kuyrugu ORDER BY id ASC LIMIT 500`).all();
    if (satirlar.length === 0) return;

    db.prepare(`DELETE FROM push_kuyrugu WHERE id IN (${satirlar.map(() => '?').join(',')})`).run(...satirlar.map(s => s.id));

    const gruplar = {};
    satirlar.forEach(s => { (gruplar[s.kullanici_id] = gruplar[s.kullanici_id] || []).push(s); });

    let gonderilen = 0, cihazsiz = 0;
    for (const uid of Object.keys(gruplar)) {
        const cihazlar = db.prepare(`SELECT token, platform FROM push_tokenlari WHERE kullanici_id = ? AND acik = 1`).all(uid);
        if (cihazlar.length === 0) { cihazsiz++; continue; }
        gonderilen++;
        const m = pushMetniBirlestir(gruplar[uid]);
        const rozet = db.prepare(`SELECT COUNT(*) AS n FROM bildirim_gecmisi WHERE kullanici_id = ? AND okundu = 0`).get(uid).n;
        await pushGonderHepsi(cihazlar, m.baslik, m.govde, { tur: String(gruplar[uid][0].tur || '') }, rozet);
    }
    console.log(`[push] kuyruk: ${satirlar.length} bildirim, ${gonderilen} kullanıcıya gönderildi, ${cihazsiz} kullanıcının açık cihazı yok (sadece zilde görünür)`);
}

function tahsilatliTesisiVarMi(p) {
    return (p.varliklar || []).some(v => {
        if (!v || (v.durum !== 'sahip' && v.durum !== 'ilan-aktif') || !v.isim) return false;
        const s = String(v.isim).toLocaleLowerCase('tr-TR');
        return s !== 'konut' && !s.includes('arsa');
    });
}

// Admin panelindeki ödeme saatlerinde, tahsil edilecek tesisi olanlara bildirim
function tahsilatBildirimleriniKuyrugaAl(simdi) {
    const ayar = ayarOku();
    const prog = Array.isArray(ayar.odemeProgrami) ? ayar.odemeProgrami : [];
    simdi = simdi || new Date();
    const saat = istanbulSaat(simdi), dakika = istanbulDakika(simdi), gun = istanbulGun(simdi);
    prog.forEach(pr => {
        if (Number(pr.saat) !== saat || Number(pr.dakika || 0) !== dakika) return;
        const anahtar = `tahsilat-${gun}-${pr.saat}-${pr.dakika || 0}`;
        const r = db.prepare(`INSERT OR IGNORE INTO push_isaret (anahtar, zaman) VALUES (?, ?)`).run(anahtar, Date.now());
        if (r.changes === 0) return;
        const uyeler = db.prepare(`SELECT id, portfoy FROM kullanicilar WHERE son_guncelleme > ?`).all(Date.now() - 14 * 24 * 60 * 60 * 1000);
        let sayi = 0;
        uyeler.forEach(u => {
            let p = {};
            try { p = JSON.parse(u.portfoy || '{}'); } catch (e) { return; }
            if (!tahsilatliTesisiVarMi(p)) return;
            pushKuyrugaEkle(u.id, 'tahsilat', 'Tahsilat zamanı 💰', 'Tesislerinizin geliri hazır. Bir saat içinde TAHSİL ET diyerek toplayın!');
            sayi++;
        });
        console.log(`[push] tahsilat penceresi ${pr.saat}:${String(pr.dakika || 0).padStart(2, '0')} -> ${sayi} kullanıcıya bildirim kuyruğa alındı`);
        db.prepare(`DELETE FROM push_isaret WHERE zaman < ?`).run(Date.now() - 3 * 24 * 60 * 60 * 1000);
    });
}

// Kur ve faizlerin SON değişim yönü: 1 = yükseldi, -1 = düştü. Değişmeyenin eski yönü korunur.
function yonleriHesapla(eski, yeni) {
    const y = Object.assign({}, (eski && eski.yonler) || {});
    const karsilastir = (anahtar, a, b) => {
        const na = Number(a), nb = Number(b);
        if (isNaN(na) || isNaN(nb) || na === nb) return;
        y[anahtar] = nb > na ? 1 : -1;
    };
    ['dolar', 'euro', 'altin'].forEach(k => {
        const ea = ((eski && eski.kurlar) || {})[k] || {}, ya = ((yeni && yeni.kurlar) || {})[k] || {};
        karsilastir(k + 'Alis', ea.alis, ya.alis);
        karsilastir(k + 'Satis', ea.satis, ya.satis);
    });
    const ef = (eski && eski.faizOranlari) || {}, yf = (yeni && yeni.faizOranlari) || {};
    karsilastir('vadeliFaiz', ef.vadeliGunluk, yf.vadeliGunluk);
    karsilastir('krediFaiz', ef.yatirimKredisiYuzde, yf.yatirimKredisiYuzde);
    return y;
}

// Kur / faiz değişikliği metni (değişen bir şey yoksa boş döner)
function piyasaDegisimMetni(eski, yeni) {
    const f2 = x => Number(x).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const ad = { dolar: 'Ecarcoin', euro: 'Ecarium', altin: 'EcarAu' };
    const parcalar = [];
    const ek = (eski && eski.kurlar) || {}, yk = (yeni && yeni.kurlar) || {};
    ['dolar', 'euro', 'altin'].forEach(k => {
        const a = ek[k] || {}, b = yk[k] || {};
        if (b.alis === undefined && b.satis === undefined) return;
        if (Number(a.alis) !== Number(b.alis) || Number(a.satis) !== Number(b.satis)) {
            parcalar.push(`${ad[k]} Alış ${f2(b.alis || 0)} / Satış ${f2(b.satis || 0)}`);
        }
    });
    const ef = (eski && eski.faizOranlari) || {}, yf = (yeni && yeni.faizOranlari) || {};
    if (yf.vadeliGunluk !== undefined && Number(ef.vadeliGunluk) !== Number(yf.vadeliGunluk)) {
        parcalar.push(`Vadeli hesap günlük faizi %${(Number(yf.vadeliGunluk) * 100).toFixed(1)}`);
    }
    if (yf.yatirimKredisiYuzde !== undefined && Number(ef.yatirimKredisiYuzde) !== Number(yf.yatirimKredisiYuzde)) {
        parcalar.push(`Kredi faizi %${yf.yatirimKredisiYuzde}`);
    }
    return parcalar.join(' • ');
}

let _sonPiyasaPush = 0;
function piyasaDegisimiBildir(eski, yeni) {
    try {
        const metin = piyasaDegisimMetni(eski, yeni);
        if (!metin) { console.log('[push] ayarlar kaydedildi ama kur/faiz değişikliği yok, bildirim yok'); return; }
        const uyeler = db.prepare(`SELECT id FROM kullanicilar WHERE son_guncelleme > ?`).all(Date.now() - 14 * 24 * 60 * 60 * 1000);
        console.log('[push] piyasa değişimi: "' + metin + '" -> ' + uyeler.length + ' kullanıcı kuyruğa alındı');
        uyeler.forEach(u => pushKuyrugaEkle(u.id, 'piyasa', 'Piyasada değişiklik 📈', metin));
    } catch (e) { console.error('[push] Piyasa bildirimi:', e.message); }
}

setInterval(() => {
    try { tahsilatBildirimleriniKuyrugaAl(); } catch (e) { console.error('[push] Tahsilat bildirimi:', e.message); }
}, 30000);
setInterval(() => {
    pushKuyrugunuBosalt().catch(e => console.error('[push] Push kuyruğu:', e.message));
}, 30000);
console.log('[push] bildirim sistemi başlatıldı (zil + push döngüleri aktif)');

// --- 🔔 Zil: uygulama içi bildirim geçmişi ---
app.get('/api/bildirim-merkezi', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        const uid = req.session.kullanici.id;
        const okunmamis = db.prepare(`SELECT COUNT(*) AS n FROM bildirim_gecmisi WHERE kullanici_id = ? AND okundu = 0`).get(uid).n;
        if (req.query.ozet === '1') return res.json({ basari: true, okunmamis });
        const liste = db.prepare(`SELECT id, tur, baslik, govde, zaman, okundu FROM bildirim_gecmisi WHERE kullanici_id = ? ORDER BY id DESC LIMIT 50`).all(uid);
        res.json({ basari: true, okunmamis, bildirimler: liste });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

app.post('/api/bildirim-oku', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        db.prepare(`UPDATE bildirim_gecmisi SET okundu = 1 WHERE kullanici_id = ?`).run(req.session.kullanici.id);
        apnsRozetiGuncelle(req.session.kullanici.id, 0);
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// Firebase konsolundan atılan bildirimler sunucumuzdan geçmez; telefon bunları yakalayıp buraya gönderir ve zile eklenir.
// Kendi bildirimlerimiz zaten zilde olduğu için istemci onları göndermez. Tekrarlar kimlikle (dis_id) engellenir.
app.post('/api/bildirim-yakala', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    const liste = req.body && req.body.bildirimler;
    if (!Array.isArray(liste)) return res.status(400).json({ basari: false, mesaj: 'Geçersiz veri.' });
    try {
        const uid = req.session.kullanici.id, simdi = Date.now();
        const temiz = (v, n) => String(v === undefined || v === null ? '' : v).replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
        let eklenen = 0;
        let saatlik = db.prepare(`SELECT COUNT(*) AS n FROM bildirim_gecmisi WHERE kullanici_id = ? AND tur = 'duyuru' AND zaman > ?`).get(uid, simdi - 3600 * 1000).n;
        for (const b of liste.slice(0, 20)) {
            if (saatlik >= 40) break;   // kötüye kullanımı sınırla
            const baslik = temiz(b && b.baslik, 120), govde = temiz(b && b.govde, 500);
            if (!baslik && !govde) continue;
            const disId = b && b.disId ? temiz(b.disId, 120) : null;
            // Güvenilir mesaj kimliği (m:...) yoksa, aynı içerik son 3 dakikada zaten kaydedilmişse tekrar sayılır
            if (!disId || !/^m:/.test(disId)) {
                if (db.prepare(`SELECT 1 FROM bildirim_gecmisi WHERE kullanici_id = ? AND baslik = ? AND govde = ? AND zaman > ?`).get(uid, baslik, govde, simdi - 3 * 60 * 1000)) continue;
            }
            const r = db.prepare(`INSERT OR IGNORE INTO bildirim_gecmisi (kullanici_id, tur, baslik, govde, zaman, okundu, dis_id) VALUES (?, 'duyuru', ?, ?, ?, 0, ?)`).run(uid, baslik, govde, simdi, disId);
            if (r.changes > 0) { eklenen++; saatlik++; }
        }
        res.json({ basari: true, eklenen });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

app.post('/api/bildirim-temizle', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        db.prepare(`DELETE FROM bildirim_gecmisi WHERE kullanici_id = ?`).run(req.session.kullanici.id);
        apnsRozetiGuncelle(req.session.kullanici.id, 0);
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

app.post('/api/push-kaydet', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    const token = String((req.body && req.body.token) || '').trim();
    if (token.length < 20 || token.length > 4096) return res.status(400).json({ basari: false, mesaj: 'Geçersiz token' });
    try {
        const uid = req.session.kullanici.id;
        // Apple (APNs) token'ı yalnızca onaltılık rakam/harftir; Firebase (Android) token'ı iki nokta içerir
        const platform = ((req.body && req.body.platform === 'ios') || /^[0-9a-fA-F]{64,200}$/.test(token)) ? 'ios' : 'android';
        const tercih = db.prepare(`SELECT acik FROM push_tokenlari WHERE kullanici_id = ? LIMIT 1`).get(uid);
        const acik = tercih ? tercih.acik : 1;
        const mevcut = db.prepare(`SELECT id FROM push_tokenlari WHERE token = ?`).get(token);
        if (mevcut) {
            db.prepare(`UPDATE push_tokenlari SET kullanici_id = ?, acik = ?, tarih = ?, platform = ? WHERE token = ?`).run(uid, acik, Date.now(), platform, token);
        } else {
            db.prepare(`INSERT INTO push_tokenlari (kullanici_id, token, acik, tarih, platform) VALUES (?, ?, ?, ?, ?)`).run(uid, token, acik, Date.now(), platform);
        }
        console.log(`[push] cihaz kaydedildi: kullanıcı ${uid} (${platform})`);
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

app.get('/api/push-ayar', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        const satirlar = db.prepare(`SELECT acik FROM push_tokenlari WHERE kullanici_id = ?`).all(req.session.kullanici.id);
        res.json({ basari: true, kayitli: satirlar.length > 0, acik: satirlar.some(r => r.acik === 1) });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

app.post('/api/push-ayar', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        db.prepare(`UPDATE push_tokenlari SET acik = ? WHERE kullanici_id = ?`).run(req.body && req.body.acik ? 1 : 0, req.session.kullanici.id);
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

app.post('/api/push-sil', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        const token = String((req.body && req.body.token) || '').trim();
        if (token) db.prepare(`DELETE FROM push_tokenlari WHERE token = ? AND kullanici_id = ?`).run(token, req.session.kullanici.id);
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// 🔧 PUSH TEST UCU (sadece admin)
// ?email=...   -> hedef üye (boşsa kendi hesabın)
// ?kuyruk=1    -> bildirimi gerçek kuyruğa ekler (tahsilat/kur gibi aynı yol), 30 sn içinde gelmeli
// (parametresiz) -> doğrudan Firebase'e gönderir, sonucu gösterir
app.get('/api/admin/push-test', adminZorunlu, async (req, res) => {
    try {
        const hedef = String(req.query.email || '').trim().toLowerCase();
        let uid = req.session.kullanici.id;
        if (hedef) {
            const u = db.prepare(`SELECT id FROM kullanicilar WHERE LOWER(TRIM(kadi)) = ? OR LOWER(TRIM(email)) = ?`).get(hedef, hedef);
            if (!u) return res.json({ basari: false, mesaj: 'Bu e-postaya ait kullanıcı bulunamadı.' });
            uid = u.id;
        }
        const tokenlar = db.prepare(`SELECT token, acik, platform FROM push_tokenlari WHERE kullanici_id = ?`).all(uid);
        const rapor = {
            hedefKullaniciId: uid,
            firebaseAnahtariVar: !!process.env.FIREBASE_SERVICE_ACCOUNT,
            sunucudaToplamCihaz: db.prepare(`SELECT COUNT(*) AS n FROM push_tokenlari`).get().n,
            bu_kullanicinin_cihazi: tokenlar.length,
            ios_cihaz: tokenlar.filter(t => t.platform === 'ios').length,
            apnsAyariVar: !!apnsAyar(),
            bildirimi_acik_olan: tokenlar.filter(t => t.acik === 1).length,
            sunucuSaati: istanbulSaat() + ':' + String(istanbulDakika()).padStart(2, '0'),
            sessizSaatMi: sessizSaatMi(),
            kuyrukBekleyen: db.prepare(`SELECT COUNT(*) AS n FROM push_kuyrugu`).get().n,
            kuyrukSonCalismaSaniyeOnce: _sonKuyrukCalisma ? Math.round((Date.now() - _sonKuyrukCalisma) / 1000) : 'HİÇ ÇALIŞMADI'
        };
        const m = fcmAl();
        rapor.firebaseHazir = !!m;

        if (req.query.kuyruk === '1') {
            pushKuyrugaEkle(uid, 'test', 'Ecarix kuyruk testi 🔔', 'Bu bildirim gerçek bildirim kuyruğundan geldi.');
            rapor.kuyrugaEklendi = 'EVET - 30 saniye içinde gelmeli' + (rapor.sessizSaatMi ? ' (şu an sessiz saat, sabaha bekler!)' : '');
        } else {
            const androidT = tokenlar.filter(t => t.platform !== 'ios').map(t => t.token);
            const iosT = tokenlar.filter(t => t.platform === 'ios').map(t => t.token);
            if (m && androidT.length > 0) {
                const r = await m.sendEachForMulticast({
                    tokens: androidT,
                    notification: { title: 'Ecarix test', body: 'Bildirim sistemi çalışıyor 🎉' },
                    android: { priority: 'high' }
                });
                rapor.gonderimSonucu = r.responses.map(x => x.success ? 'GİTTİ' : ((x.error && x.error.code) + ' — ' + (x.error && x.error.message)));
            }
            if (iosT.length > 0) {
                const a = await apnsGonder(iosT, 'Ecarix test', 'Bildirim sistemi çalışıyor 🎉', {});
                rapor.iosGonderimSonucu = a.sonuclar;
            }
        }
        res.json({ basari: true, rapor });
    } catch (e) {
        res.status(500).json({ basari: false, mesaj: e.message });
    }
});
// --- 📧 E-POSTA DOĞRULAMA KODU (üyelik ve şifre sıfırlama, sunucuda doğrulanır) ---
db.prepare(`CREATE TABLE IF NOT EXISTS dogrulama_kodlari (
    email TEXT NOT NULL,
    amac TEXT NOT NULL,
    kod_hash TEXT NOT NULL,
    son_kullanma INTEGER NOT NULL,
    deneme INTEGER DEFAULT 0,
    son_istek INTEGER NOT NULL,
    saat_baslangic INTEGER NOT NULL,
    saat_sayi INTEGER DEFAULT 1,
    PRIMARY KEY (email, amac)
)`).run();

function kodHashle(email, amac, kod) {
    return crypto.createHmac('sha256', process.env.SESSION_SECRET || 'cok-gizli-bir-anahtar-2026')
        .update(`${amac}|${email}|${kod}`).digest('hex');
}

// E-posta ayarlıysa kod e-postayla gider. Ayarlı değilse (geçici) üyelikte kod ekranda gösterilir, şifre sıfırlama kapalı kalır.
function mailModuAktif() { return !!(process.env.MAIL_USER && process.env.MAIL_PASS); }

let _mailTransport = null;
function mailTransportAl() {
    if (_mailTransport) return _mailTransport;
    if (!mailModuAktif()) return null;
    let nodemailer;
    try { nodemailer = require('nodemailer'); } catch (e) { console.error('[mail] nodemailer kurulu değil'); return null; }
    const port = Number(process.env.MAIL_PORT || 465);
    _mailTransport = nodemailer.createTransport({
        host: process.env.MAIL_HOST || 'smtp.gmail.com',
        port: port,
        secure: port === 465,
        auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS }
    });
    return _mailTransport;
}

async function kodMailiGonder(email, kod, amac) {
    const t = mailTransportAl();
    if (!t) throw new Error('E-posta servisi hazır değil');
    const sifre = amac === 'sifre';
    await t.sendMail({
        from: `"Ecarix" <${process.env.MAIL_USER}>`,
        to: email,
        subject: sifre ? 'Ecarix şifre sıfırlama kodunuz' : 'Ecarix üyelik doğrulama kodunuz',
        text: `Ecarix ${sifre ? 'şifre sıfırlama' : 'üyelik doğrulama'} kodunuz: ${kod}\n\nKod 10 dakika geçerlidir. Bu işlemi siz yapmadıysanız bu e-postayı dikkate almayın.`,
        html: `<div style="font-family:Arial,sans-serif;max-width:420px"><h2 style="color:#002366">Ecarix</h2><p>${sifre ? 'Şifre sıfırlama' : 'Üyelik doğrulama'} kodunuz:</p><p style="font-size:30px;font-weight:bold;letter-spacing:6px;color:#b8860b">${kod}</p><p style="color:#555">Kod 10 dakika geçerlidir. Bu işlemi siz yapmadıysanız bu e-postayı dikkate almayın.</p></div>`
    });
}

async function dogrulamaKoduIste(email, amac) {
    email = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) {
        return { durum: 200, basari: false, mesaj: 'Geçerli bir e-posta adresi girin.' };
    }
    const kayitli = db.prepare(`SELECT id FROM kullanicilar WHERE LOWER(TRIM(email)) = ?`).get(email);
    if (amac === 'kayit' && kayitli) return { durum: 200, basari: false, mesaj: 'Bu e-posta adresi zaten kullanılıyor!' };
    if (amac === 'sifre' && !kayitli) return { durum: 200, basari: false, mesaj: 'Bu e-postaya kayıtlı bir üyelik bulunamadı.' };
    const mailVar = mailModuAktif();
    if (amac === 'sifre' && !mailVar) {
        return { durum: 200, basari: false, mesaj: 'Şifre sıfırlama şu an kullanılamıyor. Lütfen alpdo77@hotmail.com adresine yazın.' };
    }

    const simdi = Date.now();
    const eski = db.prepare(`SELECT * FROM dogrulama_kodlari WHERE email = ? AND amac = ?`).get(email, amac);
    let saatSayi = 1, saatBaslangic = simdi;
    if (eski) {
        if (simdi - eski.son_istek < 60 * 1000) return { durum: 429, basari: false, mesaj: 'Yeni kod için lütfen 1 dakika bekleyin.' };
        if (simdi - eski.saat_baslangic < 60 * 60 * 1000) {
            if (eski.saat_sayi >= 5) return { durum: 429, basari: false, mesaj: 'Bu e-posta için saatlik kod sınırına ulaşıldı. Lütfen daha sonra tekrar deneyin.' };
            saatSayi = eski.saat_sayi + 1;
            saatBaslangic = eski.saat_baslangic;
        }
    }

    const kod = String(crypto.randomInt(100000, 1000000));
    if (mailVar) await kodMailiGonder(email, kod, amac);   // gönderilemezse kayıt yapılmaz
    db.prepare(`INSERT OR REPLACE INTO dogrulama_kodlari (email, amac, kod_hash, son_kullanma, deneme, son_istek, saat_baslangic, saat_sayi) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(email, amac, kodHashle(email, amac, kod), simdi + 10 * 60 * 1000, simdi, saatBaslangic, saatSayi);
    return mailVar ? { durum: 200, basari: true } : { durum: 200, basari: true, ekrandaKod: kod };
}

function kodSil(email, amac) {
    db.prepare(`DELETE FROM dogrulama_kodlari WHERE email = ? AND amac = ?`).run(String(email || '').trim().toLowerCase(), amac);
}

function kodDogrula(email, amac, kod) {
    email = String(email || '').trim().toLowerCase();
    kod = String(kod || '').trim();
    const k = db.prepare(`SELECT * FROM dogrulama_kodlari WHERE email = ? AND amac = ?`).get(email, amac);
    if (!k) return { ok: false, mesaj: 'Önce e-postanıza doğrulama kodu isteyin.' };
    if (Date.now() > k.son_kullanma) { kodSil(email, amac); return { ok: false, mesaj: 'Kodun süresi doldu, yeni kod isteyin.' }; }
    if (k.deneme >= 5) { kodSil(email, amac); return { ok: false, mesaj: 'Çok fazla hatalı deneme. Yeni kod isteyin.' }; }
    const beklenen = Buffer.from(k.kod_hash, 'hex');
    const gelen = Buffer.from(kodHashle(email, amac, kod), 'hex');
    if (beklenen.length !== gelen.length || !crypto.timingSafeEqual(beklenen, gelen)) {
        db.prepare(`UPDATE dogrulama_kodlari SET deneme = deneme + 1 WHERE email = ? AND amac = ?`).run(email, amac);
        return { ok: false, mesaj: 'Hatalı doğrulama kodu!' };
    }
    return { ok: true };
}

const kodIstekLimiti = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { basari: false, mesaj: 'Çok fazla kod isteği yaptınız. Lütfen 15 dakika sonra tekrar deneyin.' }
});
const dogrulamaLimiti = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { basari: false, basarili: false, mesaj: 'Çok fazla deneme yaptınız. Lütfen 15 dakika sonra tekrar deneyin.' }
});

app.post('/api/kod-iste', kodIstekLimiti, async (req, res) => {
    try {
        const amac = (req.body && req.body.amac === 'sifre') ? 'sifre' : 'kayit';
        const s = await dogrulamaKoduIste(req.body && req.body.email, amac);
        const { durum, ...govde } = s;
        res.status(durum).json(govde);
    } catch (e) {
        console.error('[mail] kod gönderilemedi:', e.message);
        res.status(500).json({ basari: false, mesaj: 'E-posta gönderilemedi. Lütfen biraz sonra tekrar deneyin.' });
    }
});
console.log('[mail] doğrulama kodu sistemi hazır (' + (mailModuAktif() ? 'e-posta modu' : 'e-posta ayarı YOK: üyelik kodu ekranda gösterilir, şifre sıfırlama kapalı') + ')');

// --- API Rotaları ---

// --- 🔒 GİRDİ DOĞRULAMA ---
const AD_DESENI = /^[\p{L}\p{N} .\-]{2,40}$/u;
function adGecerliMi(ad) { return AD_DESENI.test(String(ad || '').trim()); }
// Eski kayıtlardaki tehlikeli karakterleri (< > " ' & ...) ekrana gitmeden temizler
function adGoster(ad) { return String(ad || '').replace(/[^\p{L}\p{N} .\-]/gu, '').trim().slice(0, 60); }
// --- 🧹 UYGUNSUZ ŞİRKET ADI FİLTRESİ ---
// Kısa ve belirsiz kelimeler (sik, anan, aq...) sadece TAM KELİME olarak engellenir; böylece Adam, Kamil, Samet, Ramazan, Sikke gibi
// normal adlar reddedilmez. Uzun ve kesin küfürler kelimenin içinde geçse de engellenir. Türkçe harfler ve 1/3/4/0 gibi
// rakamla yazım (s1k), harf araya boşluk/nokta koyma (a m k, A.M.K) ve harf tekrarı (yarrrak) de yakalanır.
function filtreTekle(x) { return x.replace(/(.)\1+/g, '$1'); }
const FILTRE_ALT_DIZGE = ['orospu', 'oruspu', 'sikerim', 'sikeyim', 'siktir', 'gotveren', 'pezevenk', 'aminakoy', 'amcik', 'kahpe', 'fahise'].map(filtreTekle);
const FILTRE_TAM_KELIME = ['yarak', 'yarrak', 'ibne', 'amk', 'aq', 'sik', 'anan', 'anani', 'ananin', 'meme', 'pipi', 'sex', 'seks', 'porn', 'porno', 'fuck', 'shit', 'bitch', 'dick', 'pussy', 'cunt', 'nazi', 'hitler'].map(filtreTekle);
const FILTRE_AKSANLI_KELIME = ['piç', 'göt', 'götveren', 'amcık'];
function adUygunMu(ad) {
    const ham = String(ad || '').toLocaleLowerCase('tr-TR');
    if (ham.split(/[^\p{L}]+/u).filter(Boolean).some(k => FILTRE_AKSANLI_KELIME.includes(k))) return false;
    const sade = ham.replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ı/g, 'i').replace(/ö/g, 'o').replace(/ş/g, 's').replace(/ü/g, 'u')
        .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's');
    const kelimeler = sade.split(/[^a-z]+/).filter(Boolean);
    // Art arda gelen tek harfleri birleştir: "a m k" -> "amk"
    const birlesik = []; let tek = '';
    kelimeler.forEach(k => { if (k.length === 1) tek += k; else { if (tek) { birlesik.push(tek); tek = ''; } birlesik.push(k); } });
    if (tek) birlesik.push(tek);
    return !birlesik.some(k => { const t = filtreTekle(k); return FILTRE_TAM_KELIME.includes(t) || FILTRE_ALT_DIZGE.some(x => t.includes(x)); });
}
// --- 🔐 ŞİFRE KURALI ---
// Yeni üyelik ve şifre yenilemede uygulanır. Mevcut üyelerin eski şifreleri çalışmaya devam eder.
const SIFRE_YASAKLI = new Set(['12345678', '123456789', '1234567890', '87654321', '11111111', '00000000', '12341234', '123123123', '12121212',
    'password', 'password1', 'password123', 'qwertyui', 'qwerty123', 'qwertyuiop', '1q2w3e4r', 'abcd1234', 'abcdefgh', 'asdfghjk', 'zxcvbnm1',
    'iloveyou', 'admin123', 'welcome1', 'sifre123', 'sifre1234', 'sifresifre', 'parola123', 'ecarix123', 'ecarix1234', 'oyunoyun', 'istanbul34', 'ankara0606']);
function sifreKuralKontrol(sifre, email) {
    const s = String(sifre === undefined || sifre === null ? '' : sifre);
    if (s.length < 8) return 'Şifre en az 8 karakter olmalıdır.';
    if (s.length > 128) return 'Şifre en fazla 128 karakter olabilir.';
    if (/^(.)\1+$/.test(s)) return 'Şifre tek bir karakterden oluşamaz.';
    // Türkçe yerel ayarla küçültmek 'I' harfini 'ı' yapar ve yasak listesinden kaçırır; bu yüzden sade küçültme + ı->i dönüşümü
    const k = s.toLowerCase().replace(/\u0307/g, '').replace(/ı/g, 'i');
    if (SIFRE_YASAKLI.has(k)) return 'Bu şifre çok yaygın ve kolay tahmin edilir. Lütfen daha özgün bir şifre seçin.';
    const e = String(email || '').trim().toLowerCase();
    if (e && (k === e || k === e.split('@')[0])) return 'Şifreniz e-posta adresinizle aynı olamaz.';
    return null;
}

function konumTemizle(k) { return String(k || '').replace(/[^\p{L}\p{N} ().\-]/gu, '').trim().slice(0, 40) || null; }
function resimNoTemizle(n) { const x = Number(n); return Number.isFinite(x) ? Math.abs(Math.floor(x)) % 10 : null; }
function ilanTipiGecerliMi(tip, fiyatlar) {
    const f = fiyatlar || ayarOku().satisFiyatlari || {};
    return typeof tip === 'string' && Object.prototype.hasOwnProperty.call(f, tip) && tip !== 'Bayi' && Number(f[tip]) > 0;
}
// Satıcının portföyünde bu ilana karşılık gelen varlık var mı?
function ilanVarligiVarMi(portfoy, ilanTipi, varlikId) {
    return (portfoy.varliklar || []).some(v => v && v.isim === ilanTipi &&
        (varlikId ? String(v.id) === String(varlikId) : v.durum === 'ilan-aktif'));
}

// Açılışta: geçersiz türdeki veya sahipsiz (hayalet) ilanları temizler
function ilanlariTemizle() {
    try {
        let silinen = 0;
        const fiyatlarT = ayarOku().satisFiyatlari || {};
        db.prepare(`SELECT * FROM ilanlar`).all().forEach(il => {
            let gecerli = ilanTipiGecerliMi(il.ilan_tipi, fiyatlarT);
            if (gecerli) {
                const row = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(il.kullanici_id);
                let d = {}; try { d = JSON.parse(il.detaylar || '{}'); } catch (e) {}
                let p = {}; try { p = JSON.parse((row && row.portfoy) || '{}'); } catch (e) {}
                gecerli = !!row && ilanVarligiVarMi(p, il.ilan_tipi, d.varlikId);
            }
            if (!gecerli) { db.prepare(`DELETE FROM ilanlar WHERE id = ?`).run(il.id); silinen++; }
        });
        if (silinen > 0) { ilanCacheTemizle(); console.log(`[güvenlik] ${silinen} geçersiz/hayalet ilan temizlendi.`); }
    } catch (e) { console.error('İlan temizliği:', e.message); }
}
// Açılışta: eski hatalardan kalan takılı "işlemde" işaretlerini ve ilanı olmadığı hâlde "ilanda" görünen varlıkları düzeltir
function bayatBayraklariTemizle() {
    try {
        let duzeltilen = 0, ilanDuzeltilen = 0;
        db.prepare(`SELECT id, portfoy FROM kullanicilar`).all().forEach(u => {
            let p; try { p = JSON.parse(u.portfoy || '{}'); } catch (e) { return; }
            if (!Array.isArray(p.varliklar)) return;
            const ilanlar = db.prepare(`SELECT id, detaylar FROM ilanlar WHERE kullanici_id = ?`).all(u.id);
            const ilanVarlikIdleri = new Set(), ilanIdleri = new Set(ilanlar.map(i => String(i.id)));
            ilanlar.forEach(i => { try { const d = JSON.parse(i.detaylar || '{}'); if (d.varlikId !== undefined && d.varlikId !== null) ilanVarlikIdleri.add(String(d.varlikId)); } catch (e) {} });
            let degisti = false;
            p.varliklar.forEach(v => {
                if (!v) return;
                if (v._islemde !== undefined || v._islemdeBas !== undefined) { delete v._islemde; delete v._islemdeBas; degisti = true; duzeltilen++; }
                if (v.durum === 'ilan-aktif' && !ilanVarlikIdleri.has(String(v.id)) && !(v.sunucuIlanId && ilanIdleri.has(String(v.sunucuIlanId)))) {
                    v.durum = 'sahip'; delete v.sunucuIlanId; delete v.ilanSahibi; delete v.ilanVerilisZamani; degisti = true; ilanDuzeltilen++;
                }
            });
            if (degisti) db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(p), u.id);
        });
        if (duzeltilen || ilanDuzeltilen) console.log(`[düzeltme] ${duzeltilen} takılı "işlemde" işareti temizlendi, ${ilanDuzeltilen} hayalet ilan durumu "sahip"e çevrildi.`);
    } catch (e) { console.error('Bayrak temizliği:', e.message); }
}
setTimeout(() => { ilanlariTemizle(); bayatBayraklariTemizle(); duzSifreSayisiniYaz(); }, 5000);

// --- 🏆 ZENGİNLER LİSTESİ (sunucuda hesaplanır, önbelleğe alınır) ---
// Eskiden her oyuncu 12 saniyede bir TÜM üyelerin portföyünü indiriyordu (1000 üyede istek başına 5 MB).
// Artık servet sunucuda hesaplanır, 20 sn önbelleğe alınır; oyuncuya sadece ilk 100 ve kendi sırası gider.
function sunucuServetHesapla(p, fiyatlar, kurlar, faizOranlari) {
    let varlik = 0;
    (p.varliklar || []).forEach(v => {
        if (!v) return;
        const f = Number(fiyatlar[v.isim]) || 0;
        if (v.durum === 'sahip' || v.durum === 'ilan-aktif') varlik += f;
        else if (v.durum === 'inşaat') varlik += v.isim === 'Konut' ? f * 30 : f;   // Konut yatırımı bitince 30 daire verir
    });
    let borc;
    if (Array.isArray(p.krediler) && p.krediler.length > 0) {
        borc = p.krediler.reduce((t, kr) => t + ((kr && kr.kalanBorc > 0) ? krediErkenKapamaTutari(kr, faizOranlari) : 0), 0);
    } else {
        borc = Number(p.kredi) || 0;
    }
    const nakit = Number(p.nakit !== undefined ? p.nakit : p.para) || 0;
    const vadeli = Number(p.vadeli !== undefined ? p.vadeli : p.vadeliHesap) || 0;
    const kur = k => (kurlar && kurlar[k] && Number(kurlar[k].satis)) || 0;
    return nakit + vadeli + varlik + (Number(p.altin) || 0) * kur('altin') + (Number(p.dolar) || 0) * kur('dolar') + (Number(p.euro) || 0) * kur('euro') - borc;
}

let _zenginCache = { zaman: 0, siralama: [] };
function zenginleriHesapla() {
    const ayar = ayarOku();
    const fiyatlar = ayar.satisFiyatlari || {}, kurlar = ayar.kurlar || {}, faiz = ayar.faizOranlari || {};
    const liste = [];
    db.prepare(`SELECT id, adsoyad, portfoy FROM kullanicilar`).all().forEach(r => {
        let p = {};
        try { p = JSON.parse(r.portfoy || '{}'); } catch (e) {}
        liste.push({ uid: r.id, ad: adGoster(r.adsoyad) || 'İsimsiz Şirket', servet: sunucuServetHesapla(p, fiyatlar, kurlar, faiz), bot: false });
    });
    try { bots.liste(fiyatlar).forEach(b => liste.push({ uid: null, isim: b.isim, servet: Number(b.servet) || 0, bot: true })); } catch (e) {}
    liste.sort((a, b) => b.servet - a.servet);
    _zenginCache = { zaman: Date.now(), siralama: liste };
}
function zenginleriAl() {
    if (Date.now() - _zenginCache.zaman > 20000) zenginleriHesapla();
    return _zenginCache.siralama;
}

app.get('/api/zenginler', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        const uid = req.session.kullanici.id;
        const s = zenginleriAl();
        const liste = s.slice(0, 100).map(e => e.bot ? { isim: e.isim, servet: e.servet, bot: true } : { ad: e.ad, servet: e.servet, benim: e.uid === uid });
        const idx = s.findIndex(e => !e.bot && e.uid === uid);
        res.json({ basari: true, liste, toplam: s.length, benimSira: idx >= 0 ? idx + 1 : null, benimServet: idx >= 0 ? s[idx].servet : null });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// Eski istemciler için: giriş ister ve portföy yerine sadece servet döner (herkesin verisi artık açık değil)
app.get('/api/kullanicilar-liste', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        res.json({ basari: true, uyeler: zenginleriAl().filter(e => !e.bot).map(e => ({ adsoyad: e.ad, servet: e.servet, portfoy: { nakit: e.servet } })) });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// --- İlan listesi önbelleği (5 sn; ilan eklenince/satılınca/silinince hemen temizlenir) ---
let _ilanCache = { zaman: 0, liste: null };
function ilanCacheTemizle() { _ilanCache = { zaman: 0, liste: null }; _botCache = {}; }

app.get('/api/ilanlar', (req, res) => {
    try {
        if (!_ilanCache.liste || Date.now() - _ilanCache.zaman > 5000) {
            const fiyatlar = ayarOku().satisFiyatlari || {};
            _ilanCache = {
                zaman: Date.now(),
                liste: db.prepare(`SELECT * FROM ilanlar`).all()
                    .filter(il => ilanTipiGecerliMi(il.ilan_tipi, fiyatlar))
                    .map(ilan => {
                        let d = {}; try { d = JSON.parse(ilan.detaylar || '{}'); } catch (e) {}
                        return { ...ilan, satici_adsoyad: adGoster(ilan.satici_adsoyad), detaylar: d };
                    })
            };
        }
        const aktifKullaniciId = req.session && req.session.kullanici ? req.session.kullanici.id : null;
        res.json({ basari: true, ilanlar: _ilanCache.liste.map(i => ({ ...i, benim_mi: aktifKullaniciId && i.kullanici_id === aktifKullaniciId })) });
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.post('/api/ilan-ekle', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı!" });
    }

    // Fiyat istemciden alınmaz: her zaman sunucudaki güncel satış fiyatı kullanılır
    const { ilan_tipi, detaylar } = req.body;
    const sessionKullanici = req.session.kullanici;
    const userId = typeof sessionKullanici === 'object' ? sessionKullanici.id : sessionKullanici;
    const varlikId = detaylar && detaylar.varlikId ? detaylar.varlikId : null;
    const userAdSoyad = adGoster(typeof sessionKullanici === 'object' ? sessionKullanici.adsoyad : '') || 'Satıcı';

    if (!ilanTipiGecerliMi(ilan_tipi)) return res.status(400).json({ basari: false, mesaj: "Bu varlık türü satılamaz!" });
    if (!varlikId) return res.status(400).json({ basari: false, mesaj: "Satılacak varlık belirtilmedi!" });
    const fiyat = Number((ayarOku().satisFiyatlari || {})[ilan_tipi]);

    try {
        const transaction = db.transaction(() => {
            const userRow = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(userId);
            let portfoyObj = {};
            try { portfoyObj = JSON.parse((userRow && userRow.portfoy) || '{}'); } catch (e) {}
            const varlik = (portfoyObj.varliklar || []).find(v => v && String(v.id) === String(varlikId));
            if (!varlik || varlik.isim !== ilan_tipi || (varlik.durum !== 'sahip' && varlik.durum !== 'ilan-aktif')) {
                throw new Error("Bu varlık hesabınızda bulunamadı!");
            }

            const mevcut = db.prepare(`SELECT id, detaylar FROM ilanlar WHERE kullanici_id = ?`).all(userId)
                .find(r => { try { return String(JSON.parse(r.detaylar || '{}').varlikId) === String(varlikId); } catch (e) { return false; } });
            if (mevcut) return mevcut.id;   // zaten ilanda, ikinci ilan açma

            const temizDetay = { varlikId: varlik.id, atananKonum: konumTemizle(varlik.atananKonum || (detaylar && detaylar.atananKonum)) };
            const rn = resimNoTemizle(detaylar && detaylar.resimNo);
            if (rn !== null) temizDetay.resimNo = rn;

            const info = db.prepare(`INSERT INTO ilanlar (kullanici_id, satici_adsoyad, ilan_tipi, fiyat, detaylar) VALUES (?, ?, ?, ?, ?)`)
                .run(userId, userAdSoyad, ilan_tipi, fiyat, JSON.stringify(temizDetay));

            varlik.durum = 'ilan-aktif';
            varlik.sunucuIlanId = info.lastInsertRowid;
            varlik.ilanSahibi = 'ben';
            db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(portfoyObj), userId);
            req.session.kullanici.portfoy = portfoyObj;
            return info.lastInsertRowid;
        });

        const yeniIlanId = transaction();
        ilanCacheTemizle();
        res.json({ basari: true, id: yeniIlanId, mesaj: "İlan başarıyla yayınlandı." });
    } catch (err) {
        res.status(400).json({ basari: false, mesaj: err.message });
    }
});

app.post('/api/ilan-satin-al', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı!" });
    }

    const aliciId = req.session.kullanici.id;
    // Fiyat ve varlık türü istemciden alınmaz; sunucu kendi fiyat listesini kullanır
    const { ilanId, odenenNakit, ilanIsmi } = req.body;
    const krediVade = Number(req.body.krediVade);
    let guncelAliciPortfoy = null;

    try {
        const transaction = db.transaction(() => {
            const fiyatlar = ayarOku().satisFiyatlari || {};
            const gecerliId = ilanId !== null && ilanId !== undefined && ilanId !== 'null' && ilanId !== '';
            let ilan = null;
            if (gecerliId) {
                try { ilan = db.prepare(`SELECT * FROM ilanlar WHERE id = ?`).get(ilanId); } catch (e) { ilan = null; }
            }

            let saticiId = null;
            let ilanFiyat = 0;
            let ilanTipi = "";
            let detaylarObj = {};
            let botIlan = null;
            let resimNoSonuc = Math.floor(Math.random() * 10);

            if (ilan) {
                // GERÇEK KULLANICI İLANI (P2P)
                if (ilan.kullanici_id === aliciId) throw new Error("Kendi ilanınızı satın alamazsınız!");
                saticiId = ilan.kullanici_id;
                ilanTipi = ilan.ilan_tipi;
                try { detaylarObj = JSON.parse(ilan.detaylar || '{}'); } catch (e) { detaylarObj = {}; }

                // Geçersiz tür ya da satıcıda böyle bir varlık yoksa ilan hayalettir: sil, para basma!
                const saticiKayit = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(saticiId);
                let saticiPortfoyu = {}; try { saticiPortfoyu = JSON.parse((saticiKayit && saticiKayit.portfoy) || '{}'); } catch (e) {}
                if (!ilanTipiGecerliMi(ilanTipi) || !saticiKayit || !ilanVarligiVarMi(saticiPortfoyu, ilanTipi, detaylarObj.varlikId)) {
                    db.prepare(`DELETE FROM ilanlar WHERE id = ?`).run(ilan.id);
                    return { gecersiz: true };
                }
                ilanFiyat = Number(fiyatlar[ilanTipi]);
                detaylarObj.atananKonum = konumTemizle(detaylarObj.atananKonum);
                resimNoSonuc = (detaylarObj.resimNo !== undefined && detaylarObj.resimNo !== null) ? (resimNoTemizle(detaylarObj.resimNo) || 0) : hashNo('ilan' + ilanId);
            } else if (gecerliId) {
                // Bot ilanı: fiyat ve tür sunucudan gelir
                botIlan = bots.bul(ilanId);
                if (!botIlan) throw new Error("Bu ilan artık geçerli değil veya satılmış!");
                ilanFiyat = fiyatlar[botIlan.isim] || 2000000;
                ilanTipi = botIlan.isim;
                detaylarObj.atananKonum = konumTemizle(botIlan.atananKonum);
                resimNoSonuc = hashNo('bot' + ilanId);
            } else {
                // Kamu (banka icra) satışı: tür ve fiyat sunucudan, istemcinin söylediği fiyat dikkate alınmaz
                if (!ilanTipiGecerliMi(ilanIsmi)) throw new Error("Geçersiz mülk türü!");
                ilanTipi = ilanIsmi;
                ilanFiyat = Number(fiyatlar[ilanIsmi]);
                const rn = resimNoTemizle(req.body.detaylarResimNo);
                if (rn !== null) resimNoSonuc = rn;
                detaylarObj.atananKonum = konumTemizle(req.body.detaylarAtananKonum);
            }
            if (!(ilanFiyat > 0)) throw new Error("Fiyat belirlenemedi!");

            // PEŞİNAT: kredili alımda en az %30 (oyun kuralı), en fazla ilan fiyatı. Negatif/sıfır ödeme kabul edilmez.
            let tahsilEdilecekTutar = ilanFiyat;
            if (odenenNakit !== undefined && odenenNakit !== null) {
                const pesin = Number(odenenNakit);
                if (!Number.isFinite(pesin) || pesin < ilanFiyat * 0.30 - 1 || pesin > ilanFiyat + 0.5) {
                    throw new Error("Geçersiz peşinat tutarı! Fiyat değişmiş olabilir, sayfayı yenileyip tekrar deneyin.");
                }
                tahsilEdilecekTutar = Math.min(pesin, ilanFiyat);
            }

            // ALICI İŞLEMLERİ
            const aliciRow = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(aliciId);
            if (!aliciRow) throw new Error("Alıcı bulunamadı.");

            let aliciPortfoy = JSON.parse(aliciRow.portfoy || '{}');
            let aliciNakit = aliciPortfoy.nakit !== undefined ? aliciPortfoy.nakit : (aliciPortfoy.para || 0);

            if (aliciNakit < tahsilEdilecekTutar) {
                throw new Error("Yeterli nakit paranız (peşinatınız) yok!");
            }

            aliciNakit -= tahsilEdilecekTutar;
            aliciPortfoy.nakit = aliciNakit;
            aliciPortfoy.para = aliciNakit;
            if (!aliciPortfoy.varliklar) aliciPortfoy.varliklar = [];

            const yeniBlokeDurumu = tahsilEdilecekTutar < ilanFiyat - 0.5;

            // KREDİ: peşinat fiyattan azsa kalan tutar için kredi BURADA, satın almayla aynı işlemde açılır.
            // (Eskiden oyun krediyi önce kendi içinde açıyordu; satın alma reddedilirse borç hayalet olarak kalıyordu.)
            let yeniKredi = null;
            if (yeniBlokeDurumu) {
                if (![12, 24, 36, 48].includes(krediVade)) {
                    throw new Error("Kredi vadesi eksik. Uygulamayı tamamen kapatıp yeniden açın.");
                }
                if ((aliciPortfoy.krediler || []).some(kr => kr && ((kr.ustUsteOdenmeyen || 0) > 0 || kr.icradanKalanBorc === true))) {
                    throw new Error("Gecikmiş taksitleriniz veya icradan kalan borcunuz varken yeni kredi kullanamazsınız!");
                }
                const anapara = ilanFiyat - tahsilEdilecekTutar;
                const fz = Number((ayarOku().faizOranlari || {}).yatirimKredisiYuzde);
                const aylikFaiz = (Number.isFinite(fz) && fz > 0) ? (fz > 1 ? fz / 100 : fz) : 0;
                const aylikTaksit = aylikFaiz === 0 ? anapara / krediVade
                    : anapara * (aylikFaiz * Math.pow(1 + aylikFaiz, krediVade)) / (Math.pow(1 + aylikFaiz, krediVade) - 1);
                yeniKredi = { id: Date.now() + Math.random(), isim: ilanTipi, kalanBorc: aylikTaksit * krediVade, taksit: aylikTaksit, faiz: aylikFaiz, ustUsteOdenmeyen: 0, icradanKalanBorc: false };
                aliciPortfoy.krediler = (aliciPortfoy.krediler || []).concat([yeniKredi]);
                aliciPortfoy.kredi = aliciPortfoy.krediler.reduce((t, k) => t + (k.kalanBorc || 0), 0);
                aliciPortfoy.taksit = aliciPortfoy.krediler.reduce((t, k) => t + (k.icradanKalanBorc ? 0 : (k.taksit || k.taksitTutu || 0)), 0);
            }

            aliciPortfoy.varliklar.push({
                id: Date.now() + Math.random(),
                isim: ilanTipi,
                durum: 'sahip',
                bloke: yeniBlokeDurumu,
                krediID: yeniKredi ? yeniKredi.id : null,
                atananKonum: detaylarObj.atananKonum || null, resimNo: resimNoSonuc
            });

            db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(aliciPortfoy), aliciId);
            guncelAliciPortfoy = aliciPortfoy;

            // SATICI İŞLEMLERİ (Sadece gerçek kullanıcılar için)
            if (saticiId) {
                const saticiRow = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(saticiId);
                const saticiPortfoy = JSON.parse((saticiRow && saticiRow.portfoy) || '{}');
                const sonuc = ilanSatisiniSaticiyaUygula(saticiPortfoy, ilanTipi, detaylarObj.varlikId, ilanFiyat, ayarOku().faizOranlari);
                // Varlık bulunamazsa satıcıya ASLA para yazılmaz; tüm işlem geri alınır
                if (!sonuc) throw new Error("İlan artık geçerli değil!");
                db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(saticiPortfoy), saticiId);
                pushKuyrugaEkle(saticiId, 'ilan', 'İlanınız satıldı 🎉', `Bir oyuncu "${ilanTipi}" ilanınızı ${Math.round(ilanFiyat).toLocaleString('tr-TR')} bedelle satın aldı.`);
                bildirimEkle(saticiId, `<b>Piyasa Hareketli</b><br><br>Bir oyuncu "${ilanTipi}" ilanınızı ${Math.round(ilanFiyat).toLocaleString('tr-TR')} bedelle satın aldı!`);
            }

            if (ilan) {
                db.prepare(`DELETE FROM ilanlar WHERE id = ?`).run(ilanId);
            }
            if (botIlan) bots.al(db, ilanId, ilanFiyat);
            return true;
        });

        const sonuc = transaction();
        ilanCacheTemizle();
        if (sonuc && sonuc.gecersiz) {
            return res.status(400).json({ basari: false, mesaj: "Bu ilan artık geçerli değil." });
        }
        res.json({ basari: true, mesaj: "Satın alma gerçekleşti, mülk envantere aktarıldı.", yeniPortfoy: guncelAliciPortfoy });
    } catch (err) {
        console.error("Satın alma işlem hatası:", err.message);
        res.status(400).json({ basari: false, mesaj: err.message });
    }
});

app.post('/api/ilan-sil', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı!" });
    }

    const userId = req.session.kullanici.id;
    const { id, sunucuIlanId, ilan_tipi } = req.body;

    try {
        const transaction = db.transaction(() => {
            // 1. Kullanıcının portföyünden mülkü bulup durumunu 'sahip' yapalım 
            // ve varsa veritabanındaki eşleşen ilan ID'sini yakalayalım
            const userRow = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(userId);
            let silinecekIlanIds = [];
            if (id) silinecekIlanIds.push(id);
            if (sunucuIlanId) silinecekIlanIds.push(sunucuIlanId);

            if (userRow && userRow.portfoy) {
                let portfoyObj = typeof userRow.portfoy === 'string' ? JSON.parse(userRow.portfoy) : userRow.portfoy;
                
                if (portfoyObj && portfoyObj.varliklar && Array.isArray(portfoyObj.varliklar)) {
                    portfoyObj.varliklar.forEach(v => {
                        // Varlık ID'si veya sunucuIlanId eşleşiyorsa
                        if (
                            (id && (v.id == id || v.sunucuIlanId == id)) || 
                            (sunucuIlanId && (v.id == sunucuIlanId || v.sunucuIlanId == sunucuIlanId))
                        ) {
                            if (v.sunucuIlanId) {
                                silinecekIlanIds.push(v.sunucuIlanId);
                            }
                            v.durum = 'sahip';
                            v.ilanSahibi = null;
                            v.sunucuIlanId = null;
                            if (v._islemde) delete v._islemde;
                        }
                    });

                    db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`)
                    .run(JSON.stringify(portfoyObj), userId);
                    req.session.kullanici.portfoy = portfoyObj;
                }
            }

            // 2. Toplanan tüm olası ilan ID'lerine göre ilanlar tablosunu tertemiz sil
            if (silinecekIlanIds.length > 0) {
                const placeholders = silinecekIlanIds.map(() => '?').join(',');
                db.prepare(`DELETE FROM ilanlar WHERE kullanici_id = ? AND id IN (${placeholders})`).run(userId, ...silinecekIlanIds);
            }

            // Ek güvenlik: Eğer ilan_tipi gönderildiyse isme göre de kalıntı bırakma
            if (ilan_tipi) {
                db.prepare(`DELETE FROM ilanlar WHERE kullanici_id = ? AND ilan_tipi = ?`).run(userId, ilan_tipi);
            }
        });

        transaction();
        ilanCacheTemizle();
        res.json({ basari: true, mesaj: "İlan başarıyla kaldırıldı." });
    } catch (err) {
        console.error("İlan silme hatası:", err);
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.get('/api/oyun-ayarlari', (req, res) => {
    try {
        const kayit = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
        if (kayit && kayit.ayarlar) {
            const parsedAyarlar = JSON.parse(kayit.ayarlar);
            res.json({ basari: true, ayarlar: parsedAyarlar, sureler: parsedAyarlar.sureler || {} });
        } else {
            res.status(404).json({ basari: false, mesaj: "Ayarlar bulunamadı." });
        }
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.post('/api/admin/ayar-guncelle', adminZorunlu, (req, res) => {
    const { ayarlar, sureler } = req.body;
    if (!ayarlar) {
        return res.status(400).json({ basari: false, mesaj: "Ayar verisi boş olamaz!" });
    }

    const kayitPaketi = {
        ...ayarlar,
        sureler: sureler || {}
    };

    try {
        // 🌟 ÖNCE eski ayarları oku, sadece "sureler" kısmı gerçekten değişti mi diye kontrol edelim
        let eskiSurelerStr = '{}';
        try {
            const eskiKayit = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
            if (eskiKayit && eskiKayit.ayarlar) {
                const eskiAyarlar = JSON.parse(eskiKayit.ayarlar);
                eskiSurelerStr = JSON.stringify(eskiAyarlar.sureler || {});
            }
        } catch (e) { /* okunamazsa güvenli tarafta kal, aşağıda sıfırlama yapılır */ }

        const yeniSurelerStr = JSON.stringify(kayitPaketi.sureler || {});
        const surelerDegisti = (eskiSurelerStr !== yeniSurelerStr);
        const eskiAyarlarPush = (() => { try { return ayarOku(); } catch (e) { return {}; } })();
        kayitPaketi.yonler = yonleriHesapla(eskiAyarlarPush, kayitPaketi);
        db.prepare(`INSERT OR REPLACE INTO oyun_ayarlari (id, ayarlar) VALUES (1, ?)`).run(JSON.stringify(kayitPaketi));
        piyasaDegisimiBildir(eskiAyarlarPush, kayitPaketi);
        ilanCacheTemizle();
        _zenginCache.zaman = 0;   // fiyatlar/kurlar değişti: servetler yeniden hesaplansın

        // 🌟 DÜZELTME: Sadece süreler (faizSuresi, taksitSuresi, kiraSuresi, sirketKazancSuresi vb.)
        // gerçekten değiştiyse kullanıcıların zaman sayacını sıfırla. Fiyat, kur, gelir gibi
        // sürelerle ilgisi olmayan bir değişiklikte kullanıcıların birikmiş ilerlemesi kaybolmasın.
        if (surelerDegisti) {
            db.prepare(`UPDATE kullanicilar SET son_guncelleme = ?`).run(Date.now());
            console.log('[SÜRE DEĞİŞTİ] Süre ayarları değişti, tüm kullanıcıların zaman sayacı sıfırlandı.');
        }

        io.emit('ayarlarDegisti', {
            ayarlar: kayitPaketi,
            sureler: kayitPaketi.sureler
        });

        res.json({ basari: true, mesaj: "Ayarlar başarıyla güncellendi." });
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.get('/api/email-kontrol', (req, res) => {
    const email = (req.query.email || '').trim().toLowerCase();
    if (!email) return res.json({ basari: false, mesaj: 'E-posta gerekli' });
    try {
        const row = db.prepare(`SELECT id FROM kullanicilar WHERE LOWER(TRIM(email)) = ?`).get(email);
        res.json({ basari: true, kullanimda: !!row });
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.get('/api/ad-kontrol', (req, res) => {
    const ad = String(req.query.ad || '').trim();
    if (!ad) return res.json({ basari: false, mesaj: 'Ad gerekli' });
    const aday = ad.replace(/\s*a\.?\s*ş\.?\s*$/i, '').trim();
    if (!adGecerliMi(aday)) return res.json({ basari: true, kullanimda: true, sebep: 'gecersiz', mesaj: 'Şirket adı 2-40 karakter olmalı ve sadece harf, rakam, boşluk, nokta ve tire içerebilir.' });
    if (!adUygunMu(aday)) return res.json({ basari: true, kullanimda: true, sebep: 'uygunsuz', mesaj: 'Lütfen küfür veya uygunsuz kelime içermeyen bir şirket ismi seçin.' });
    const haric = req.session && req.session.kullanici ? req.session.kullanici.id : null;
    const sebep = adKullanimda(ad, haric);
    res.json({ basari: true, kullanimda: !!sebep, sebep });
});

app.post('/api/kayit', dogrulamaLimiti, (req, res) => {
    const { kadi, email, sifre, adsoyad, portfoy, yasOnay, sozlesmeOnay, sozlesmeVersiyon } = req.body; 

    if (!yasOnay || !sozlesmeOnay) {
    return res.status(400).json({ basari: false, mesaj: 'Sözleşme ve yaş onayı zorunludur!' });
    }
    
    if (!email) {
        return res.status(400).json({ basari: false, mesaj: 'E-posta adresi boş olamaz!' });
    }

    if (!adsoyad || !adsoyad.trim()) {
        return res.status(400).json({ basari: false, mesaj: 'Ad Soyad (Şirket ismi) boş olamaz!' });
    }

    // 🔒 Şirket adı: sadece harf, rakam, boşluk, nokta ve tire (2-40 karakter). HTML/JS karakterleri kabul edilmez.
    if (!adGecerliMi(adsoyad.trim().replace(/\s*a\.?\s*ş\.?\s*$/i, '').trim())) {
        return res.status(400).json({ basari: false, mesaj: 'Şirket adı 2-40 karakter olmalı ve sadece harf, rakam, boşluk, nokta ve tire içerebilir.' });
    }
    if (!adUygunMu(adsoyad)) {
        return res.status(400).json({ basari: false, mesaj: 'Lütfen küfür veya uygunsuz kelime içermeyen bir şirket ismi seçin.' });
    }

    // 🔐 Şifre kuralı: kod e-postası gönderilmeden ve doğrulama hakkı harcanmadan önce kontrol edilir
    const sifreHatasi = sifreKuralKontrol(sifre, email);
    if (sifreHatasi) return res.status(400).json({ basari: false, mesaj: sifreHatasi });

    // 📧 E-posta doğrulama kodu sunucuda kontrol edilir (istemciye güvenilmez)
    const emailKucuk = String(email).trim().toLowerCase();
    if (String(kadi || '').trim().toLowerCase() !== emailKucuk) {
        return res.status(400).json({ basari: false, mesaj: 'E-posta bilgisi uyuşmuyor!' });
    }
    const kodSonuc = kodDogrula(emailKucuk, 'kayit', req.body.kod);
    if (!kodSonuc.ok) return res.status(400).json({ basari: false, mesaj: kodSonuc.mesaj });

    const temizAdSoyad = adsoyad.trim().replace(/\s*a\.?\s*ş\.?\s*$/i, '').trim();

    try {
        const cakisma = adKullanimda(temizAdSoyad, null);
         if (cakisma) {
         return res.status(400).json({ basari: false, mesaj: cakisma === 'bot'
         ? 'Bu isim sistemdeki bir şirket tarafından kullanılıyor, lütfen başka bir isim seçin.'
         : 'Bu ad soyad (şirket ismi) daha önce alınmış! Lütfen başka bir tane seçin.' });
     }

        const BASLANGIC_NAKIT = 0;
        const varsayilanPortfoy = {
            nakit: BASLANGIC_NAKIT,
            para: BASLANGIC_NAKIT,
            hisseler: []
        };

        const simdi = Date.now();
        const stmt = db.prepare(`INSERT INTO kullanicilar (kadi, email, sifre, adsoyad, portfoy, son_guncelleme, sozlesme_onay_tarihi, sozlesme_versiyon) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        const info = stmt.run(kadi, email, sifreHashle(sifre), temizAdSoyad, JSON.stringify(varsayilanPortfoy), simdi, new Date().toISOString(), String(sozlesmeVersiyon || ''));
        kodSil(emailKucuk, 'kayit');
        res.json({ basari: true, id: info.lastInsertRowid, mesaj: 'Kayıt başarılı!' });
        } catch (err) {
        console.error("Kayıt hatası:", err.message); 
        if (err.message.includes('UNIQUE constraint failed')) {
            if (err.message.includes('adsoyad')) {
                return res.status(400).json({ basari: false, mesaj: 'Bu ad soyad (şirket ismi) zaten kullanımda!' });
            }
            if (err.message.includes('email')) {
                return res.status(400).json({ basari: false, mesaj: 'Bu e-posta adresi zaten alınmış!' });
            }
            if (err.message.includes('kadi')) {
                return res.status(400).json({ basari: false, mesaj: 'Bu kullanıcı adı zaten alınmış!' });
            }
        }
        return res.status(400).json({ basari: false, mesaj: 'Bu e-posta adresi zaten alınmış veya hata oluştu!' });
    }
});

app.post('/api/sifre-sifirla', dogrulamaLimiti, (req, res) => {
    const { email, yeniSifre, kod } = req.body;

    if (!email || !yeniSifre) {
        return res.json({ basarili: false, mesaj: "E-posta veya yeni şifre boş olamaz!" });
    }

    const sifreHatasiS = sifreKuralKontrol(yeniSifre, email);
    if (sifreHatasiS) return res.json({ basarili: false, mesaj: sifreHatasiS });

    // 🔒 Eski sürümde kod hiç kontrol edilmiyordu: artık sunucu e-postayla giden kodu doğrular
    const emailKucuk = String(email).trim().toLowerCase();
    const kodSonuc = kodDogrula(emailKucuk, 'sifre', kod);
    if (!kodSonuc.ok) return res.json({ basarili: false, mesaj: kodSonuc.mesaj });

    try {
        const info = db.prepare(`UPDATE kullanicilar SET sifre = ? WHERE LOWER(TRIM(email)) = ?`).run(sifreHashle(yeniSifre), emailKucuk);
        if (info.changes === 0) {
            return res.json({ basarili: false, mesaj: "Bu e-posta adresine sahip kullanıcı bulunamadı." });
        }
        kodSil(emailKucuk, 'sifre');
        res.json({ basarili: true, mesaj: "Şifreniz başarıyla güncellendi." });
    } catch (err) {
        console.error("SQL Hata:", err.message);
        return res.json({ basarili: false, mesaj: "Veritabanı hatası!" });
    }
});

app.post('/api/profil-guncelle', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı, lütfen tekrar giriş yapın." });
    }

    const userId = req.session.kullanici.id;
    const { yeniAdSoyad } = req.body;

    if (!yeniAdSoyad || !yeniAdSoyad.trim()) {
        return res.json({ basari: false, mesaj: "Yeni ad soyad boş olamaz!" });
    }

    const temizAd = yeniAdSoyad.trim();
    if (!adGecerliMi(temizAd)) {
        return res.json({ basari: false, mesaj: "Şirket adı 2-40 karakter olmalı ve sadece harf, rakam, boşluk, nokta ve tire içerebilir." });
    }
    if (!adUygunMu(temizAd)) {
        return res.json({ basari: false, mesaj: "Lütfen küfür veya uygunsuz kelime içermeyen bir şirket ismi seçin." });
    }

    try {
    const cakisma = adKullanimda(temizAd, userId);
    if (cakisma) {
       return res.json({ basari: false, mesaj: cakisma === 'bot'
        ? "Bu isim sistemdeki bir şirket tarafından kullanılıyor!"
        : "Bu ad soyad başka bir kullanıcı tarafından kullanılıyor!" });
       }

        db.prepare(`UPDATE kullanicilar SET adsoyad = ? WHERE id = ?`).run(temizAd, userId);
        req.session.kullanici.adsoyad = temizAd;
        res.json({ basari: true, mesaj: "Profil başarıyla güncellendi." });
    } catch (err) {
        console.error("Profil güncelleme veritabanı hatası:", err.message);
        return res.status(500).json({ basari: false, mesaj: "Veritabanı güncellenemedi!" });
    }
});

app.get('/api/portfoy-getir', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı!" });
    }
aktiviteIsle(req);
    try {
        const userId = req.session.kullanici.id;
        const user = db.prepare(`SELECT * FROM kullanicilar WHERE id = ?`).get(userId);
        
        if (!user) {
            return res.status(404).json({ basari: false, mesaj: "Kullanıcı bulunamadı!" });
        }

        const ayarKaydi = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
        const ayarlar = ayarKaydi ? JSON.parse(ayarKaydi.ayarlar) : {};

        // 🌟 Çevrimdışı geçen süredeki gelirleri hesaba kat!
        const guncelPortfoy = kullaniciEkonomisiniIslet(user, ayarlar) || JSON.parse(user.portfoy || '{}');
        const guncelSatirZaman = db.prepare(`SELECT son_guncelleme FROM kullanicilar WHERE id = ?`).get(userId);

           res.json({
            basari: true,
            sonGuncelleme: guncelSatirZaman ? guncelSatirZaman.son_guncelleme : Date.now(),
            nakit: guncelPortfoy.nakit !== undefined ? guncelPortfoy.nakit : (guncelPortfoy.para || 0),
            varliklar: guncelPortfoy.varliklar || [],
            gunlukGelir: guncelPortfoy.gunlukGelir || 0,
            konutKiraGeliri: guncelPortfoy.konutKiraGeliri || 0,
            krediler: guncelPortfoy.krediler || [],
            kredi: guncelPortfoy.kredi || 0,
            taksit: guncelPortfoy.taksit || 0,
            // 🌟 YENİ: Vadeli hesap ve döviz/altın artık polling ile senkron ediliyor
            vadeli: guncelPortfoy.vadeli !== undefined ? guncelPortfoy.vadeli : (guncelPortfoy.vadeliHesap || 0),
            dolar: guncelPortfoy.dolar || 0,
            euro: guncelPortfoy.euro || 0,
            altin: guncelPortfoy.altin || 0
        });
    } catch (err) {
        console.error("Portföy getirme hatası:", err.message);
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});
app.post('/api/hesabi-sil', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: 'Oturum bulunamadı!' });
    }
    const userId = req.session.kullanici.id;
    const sifre = String((req.body && req.body.sifre) || '');
    if (!sifre) return res.json({ basari: false, mesaj: 'Şifrenizi girmelisiniz.' });

    try {
        const row = db.prepare(`SELECT id, kadi, email, sifre FROM kullanicilar WHERE id = ?`).get(userId);
        if (!row) return res.status(404).json({ basari: false, mesaj: 'Kullanıcı bulunamadı!' });

        const hedefMail = String(row.kadi || row.email || '').trim().toLowerCase();
        if (hedefMail === String(ADMIN_EMAIL).trim().toLowerCase()) {
            return res.json({ basari: false, mesaj: 'Yönetici hesabı silinemez.' });
        }
        if (!sifreDogruMu(sifre, row.sifre)) {
            return res.json({ basari: false, mesaj: 'Şifre yanlış!' });
        }

        db.transaction(() => {
            db.prepare(`DELETE FROM ilanlar WHERE kullanici_id = ?`).run(userId);
            ilanCacheTemizle();
            db.prepare(`DELETE FROM giris_kayitlari WHERE kullanici_id = ?`).run(userId);
            db.prepare(`DELETE FROM push_tokenlari WHERE kullanici_id = ?`).run(userId);
            db.prepare(`DELETE FROM push_kuyrugu WHERE kullanici_id = ?`).run(userId);
            db.prepare(`DELETE FROM bildirim_gecmisi WHERE kullanici_id = ?`).run(userId);
            db.prepare(`DELETE FROM bildirimler WHERE kullanici_id = ?`).run(userId);
            db.prepare(`DELETE FROM odullu_reklam_kayit WHERE kullanici_id = ?`).run(userId);
            db.prepare(`DELETE FROM kullanicilar WHERE id = ?`).run(userId);
        })();

        req.session.destroy(() => {
            res.clearCookie('connect.sid', { path: '/' });
            res.json({ basari: true, mesaj: 'Hesabınız silindi.' });
        });
    } catch (err) {
        console.error('Hesap silme hatası:', err.message);
        res.status(500).json({ basari: false, mesaj: 'Hesap silinemedi!' });
    }
});
app.get('/api/cikis', (req, res) => {
try {
    if (req.session && req.session.girisKayitId) {
        db.prepare(`UPDATE giris_kayitlari SET cikis_tarihi = ?, son_aktif = ? WHERE id = ?`).run(Date.now(), Date.now(), req.session.girisKayitId);
    }
} catch (e) {}
    
    req.session.destroy((err) => {
        if (err) {
            console.error("Oturum yok etme hatası:", err);
        }
        res.clearCookie('connect.sid', { path: '/' });
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.json({ basari: true, mesaj: "Oturum başarıyla kapatıldı." });
    });
});
   const girisLimiti = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 10,
    message: { basari: false, mesaj: 'Çok fazla giriş denemesi yaptınız. Lütfen 5 dakika sonra tekrar deneyin.' }
    });
app.post('/api/giris', girisLimiti, (req, res) => {
 
    const { kadi, sifre } = req.body;
    if (typeof kadi !== 'string' || typeof sifre !== 'string' || sifre.length > 256 || kadi.length > 200) {
        return res.status(401).json({ basari: false, mesaj: 'E-posta veya şifre yanlış!' });
    }
    try {
       const girisAdi = kadi.trim();
       // E-posta büyük/küçük harften bağımsız aranır (iPhone'un ilk harfi büyütmesi giriş engellemesin); birebir eşleşen varsa o öncelikli
       const row0 = db.prepare(`SELECT * FROM kullanicilar WHERE LOWER(TRIM(kadi)) = LOWER(?) ORDER BY (kadi = ?) DESC, id ASC LIMIT 1`).get(girisAdi, girisAdi);
       const row = (row0 && sifreDogruMu(sifre, row0.sifre)) ? row0 : null;
    if (row && !String(row.sifre).startsWith('scrypt$')) {
    // Eski düz metin şifreyi ilk girişte hash'e yükselt
    db.prepare(`UPDATE kullanicilar SET sifre = ? WHERE id = ?`).run(sifreHashle(sifre), row.id);
    }
        if (row) {
            req.session.regenerate((err) => {
                if (err) return res.status(500).json({ basari: false, mesaj: err.message });

                const ayarKaydi = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
                const ayarlar = ayarKaydi ? JSON.parse(ayarKaydi.ayarlar) : {};
                const portfoyObj = kullaniciEkonomisiniIslet(row, ayarlar) || JSON.parse(row.portfoy || '{}');

                req.session.userId = row.id;
                req.session.kullanici = { 
                    id: row.id, 
                    kadi: row.kadi, 
                    adsoyad: adGoster(row.adsoyad), 
                    portfoy: portfoyObj 
                };
                
                aktiviteIsle(req);
                
                req.session.save((saveErr) => {
                    if (saveErr) {
                        return res.status(500).json({ basari: false, mesaj: saveErr.message });
                    }
                    res.json({ 
                        basari: true, 
                        kullanici: req.session.kullanici 
                    });
                });
            });
        } else {
            res.status(401).json({ basari: false, mesaj: 'E-posta veya şifre yanlış!' });
        }
    } catch (err) {
        return res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.get('/api/aktif-kullanici', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı" });
    }

    try {
        const userId = req.session.kullanici.id;
        const dbUser = db.prepare(`SELECT * FROM kullanicilar WHERE id = ?`).get(userId);
        
        if (!dbUser) {
            return res.status(404).json({ basari: false, mesaj: "Kullanıcı bulunamadı" });
        }

        const ayarKaydi = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
        const ayarlar = ayarKaydi ? JSON.parse(ayarKaydi.ayarlar) : {};

        const portfoyObj = kullaniciEkonomisiniIslet(dbUser, ayarlar) || JSON.parse(dbUser.portfoy || '{}');
        req.session.kullanici.portfoy = portfoyObj;

       const adminMi = String(dbUser.kadi || '').trim().toLowerCase() === ADMIN_EMAIL;
        res.json({
            id: dbUser.id,
            adsoyad: adGoster(dbUser.adsoyad),
            portfoy: portfoyObj,
            admin: adminMi
        });
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

app.post('/api/portfoy-guncelle', (req, res) => {
    if (!req.session || !req.session.kullanici) {
        return res.status(401).json({ basari: false, mesaj: "Oturum bulunamadı!" }); 
    }

    const userId = req.session.kullanici.id;
    let yeniPortfoy = req.body.portfoy || {};
    // _islemde / _islemdeBas yalnızca ekrandaki geçici işaretlerdir; sunucuya kaydedilirse varlık sonsuza dek "işlemde" kalır
    if (Array.isArray(yeniPortfoy.varliklar)) yeniPortfoy.varliklar.forEach(v => { if (v) { delete v._islemde; delete v._islemdeBas; } });

  // 🌟 YENİ: Önce sunucu ekonomisini (kira/faiz/taksit/icra) güncel zamana getir.
    // Eğer bu sırada dönemsel bir gelir/kesinti uygulandıysa, client'ın elindeki
    // (eski) nakit/kredi/taksit/vadeli değerleri artık bayattır — bunları kabul
    // etmek yerine sunucunun güncel halini geri gönderip client'ı senkronize ederiz.
     try {
        const tamMevcutRow = db.prepare(`SELECT id, portfoy, son_guncelleme FROM kullanicilar WHERE id = ?`).get(userId);
        if (tamMevcutRow) {
            const ayarKaydi2 = db.prepare(`SELECT ayarlar FROM oyun_ayarlari WHERE id = 1`).get();
            const ayarlar2 = ayarKaydi2 ? JSON.parse(ayarKaydi2.ayarlar) : {};
            const guncellenmisPortfoy = kullaniciEkonomisiniIslet(tamMevcutRow, ayarlar2) || JSON.parse(tamMevcutRow.portfoy || '{}');

            const guncelSatir = db.prepare(`SELECT son_guncelleme FROM kullanicilar WHERE id = ?`).get(userId);
            const sunucununGuncelZamani = guncelSatir ? Number(guncelSatir.son_guncelleme) : 0;
            const istemcininBildigiZaman = Number(req.body.sonGuncelleme) || 0;

            // 🌟 YENİ KONTROL: Artık sadece "bu istek sırasında bir şey değişti mi" değil,
            // "client'ın son bildiği zaman, sunucunun şu anki gerçeğiyle uyuşuyor mu" kontrol ediyoruz.
            // Bu, arka plan motorunun client'tan bağımsız yaptığı güncellemeleri de yakalar.
            if (!istemcininBildigiZaman || sunucununGuncelZamani !== istemcininBildigiZaman) {
                const sunucudan = {};
                ['nakit','vadeli','vadeliHesap','kredi','taksit','krediler','dolar','euro','altin'].forEach(k => {
                    if (guncellenmisPortfoy[k] !== undefined) sunucudan[k] = guncellenmisPortfoy[k];
                });
                if (sunucudan.nakit === undefined && guncellenmisPortfoy.para !== undefined) sunucudan.nakit = guncellenmisPortfoy.para;
                if (sunucudan.nakit !== undefined) sunucudan.para = sunucudan.nakit;
                let birlesikPortfoy = { ...yeniPortfoy, ...sunucudan };
                db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(birlesikPortfoy), userId);
                req.session.kullanici.portfoy = birlesikPortfoy;
                return res.json({ basari: true, senkron: true, portfoy: birlesikPortfoy });
            }
        }
    } catch (e) {
        console.error("Ön-senkron kontrolü hatası:", e.message);
    }
    
    // 🌟 SUNUCU TARAFi TEMİZLİK FİLTRESİ (Frontend'den gelen bozuk/eski borçları engelle!)
    if (yeniPortfoy.krediler && Array.isArray(yeniPortfoy.krediler)) {
        // Gerçekten kalan borcu olanları filtrele
        yeniPortfoy.krediler = yeniPortfoy.krediler.filter(k => k && (k.kalanBorc || 0) > 0.01);
        
        // Yeniden hesapla
        yeniPortfoy.kredi = yeniPortfoy.krediler.reduce((toplam, kr) => toplam + (kr.kalanBorc || 0), 0);
        yeniPortfoy.taksit = yeniPortfoy.krediler.reduce((toplam, kr) => {
            if (kr.icradanKalanBorc) return toplam;
            return toplam + (kr.taksitTutu || kr.taksit || 0);
        }, 0);
    }

    // Eğer toplam kredi borcu sıfıra yakınsa, tüm kredi alanlarını kökten sıfırla
    if (!yeniPortfoy.krediler || yeniPortfoy.krediler.length === 0 || yeniPortfoy.kredi < 0.01) {
        yeniPortfoy.kredi = 0;
        yeniPortfoy.taksit = 0;
        yeniPortfoy.krediler = [];
    }
const mevcutRow = db.prepare(`SELECT portfoy FROM kullanicilar WHERE id = ?`).get(userId);
if (mevcutRow && mevcutRow.portfoy) {
    let mevcut = {};
    try { mevcut = JSON.parse(mevcutRow.portfoy); } catch (e) {}
    const mevcutIdler = new Set((mevcut.varliklar || []).map(v => String(v.id)));
    const ilanIdler = new Set(db.prepare(`SELECT id FROM ilanlar WHERE kullanici_id = ?`).all(userId).map(r => String(r.id)));
    const bayat = (yeniPortfoy.varliklar || []).some(v =>
        v && v.durum === 'ilan-aktif' && v.sunucuIlanId &&
        !mevcutIdler.has(String(v.id)) && !ilanIdler.has(String(v.sunucuIlanId)));
    if (bayat) return res.json({ basari: true, senkron: true, portfoy: mevcut }); // satılmış, bayat state'i reddet
}
    const portfoyStr = JSON.stringify(yeniPortfoy);

    try {
        db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(portfoyStr, userId);
        req.session.kullanici.portfoy = yeniPortfoy;
        res.json({ basari: true, mesaj: "Portföy kaydedildi.", portfoy: yeniPortfoy });
    } catch (err) {
        console.error("Portföy güncelleme hatası:", err.message);
        return res.status(500).json({ basari: false, mesaj: err.message });
    }
});
// --- 🎁 ÖDÜLLÜ REKLAM (izle, kazan) ---
// Her sayfada (Varlıklar, Yatırım, İlanlar) günde 3 zaman aralığında 1'er ödül. Ayarlar yönetici panelinden değiştirilir.
// ÖDÜLÜ YATIRAN: AdMob'un sunucumuza yaptığı imzalı onay çağrısı (SSV). Telefondaki "izledim" bilgisine güvenilmez.
db.prepare(`CREATE TABLE IF NOT EXISTS odullu_reklam_ayar (id INTEGER PRIMARY KEY CHECK (id = 1), ayar TEXT)`).run();
db.prepare(`CREATE TABLE IF NOT EXISTS odullu_reklam_kayit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kullanici_id INTEGER, sayfa TEXT, gun TEXT, pencere INTEGER, tur TEXT, miktar REAL,
    islem_id TEXT UNIQUE, kaynak TEXT, zaman INTEGER,
    UNIQUE (kullanici_id, sayfa, gun, pencere)
)`).run();

const ODULLU_SAYFALAR = ['varlik', 'yatirim', 'ilan'];
const ODULLU_TURLER = { dolar: 'Ecarcoin', euro: 'Ecarium', altin: 'EcarAu' };
const ODULLU_VARSAYILAN = {
    aktif: true, bildirim: true,
    sayfalar: { varlik: { tur: 'dolar', miktar: 1000 }, yatirim: { tur: 'euro', miktar: 1000 }, ilan: { tur: 'altin', miktar: 10 } },
    pencereler: [{ bas: 660, bit: 840 }, { bas: 900, bit: 1080 }, { bas: 1140, bit: 1320 }]   // dakika: 11:00-14:00, 15:00-18:00, 19:00-22:00
};
const dkYaz = dk => String(Math.floor(dk / 60)).padStart(2, '0') + ':' + String(dk % 60).padStart(2, '0');
const istanbulDakikaToplam = d => istanbulSaat(d) * 60 + istanbulDakika(d);

function odulluAyariDogrula(g) {
    if (!g || typeof g !== 'object') return { hata: 'Ayar verisi boş.' };
    const a = { aktif: g.aktif !== false, bildirim: g.bildirim !== false, sayfalar: {}, pencereler: [] };
    const adlar = { varlik: 'Varlıklar', yatirim: 'Yatırım', ilan: 'İlanlar' };
    for (const s of ODULLU_SAYFALAR) {
        const x = (g.sayfalar || {})[s] || {};
        if (!ODULLU_TURLER[x.tur]) return { hata: `${adlar[s]}: ödül türü geçersiz.` };
        const m = Number(x.miktar), ust = x.tur === 'altin' ? 100000 : 100000000;
        if (!Number.isFinite(m) || m <= 0 || m > ust) return { hata: `${adlar[s]}: ödül miktarı 0'dan büyük ve en fazla ${ust.toLocaleString('tr-TR')} olmalı.` };
        a.sayfalar[s] = { tur: x.tur, miktar: m };
    }
    const p = Array.isArray(g.pencereler) ? g.pencereler : [];
    if (p.length !== 3) return { hata: 'Tam 3 zaman aralığı gerekli.' };
    for (let i = 0; i < 3; i++) {
        const bas = Number(p[i] && p[i].bas), bit = Number(p[i] && p[i].bit);
        if (!Number.isInteger(bas) || !Number.isInteger(bit) || bas < 0 || bit > 1440 || bas >= bit) return { hata: `${i + 1}. aralık geçersiz: başlangıç bitişten önce olmalı (00:00 - 24:00).` };
        if (i > 0 && bas < a.pencereler[i - 1].bit) return { hata: `${i + 1}. aralık, önceki aralıkla çakışıyor ya da sıra dışı.` };
        a.pencereler.push({ bas, bit });
    }
    return { ayar: a };
}
function odulluAyariOku() {
    try {
        const r = db.prepare(`SELECT ayar FROM odullu_reklam_ayar WHERE id = 1`).get();
        if (r && r.ayar) { const s = odulluAyariDogrula(JSON.parse(r.ayar)); if (s.ayar) return s.ayar; }
    } catch (e) {}
    return JSON.parse(JSON.stringify(ODULLU_VARSAYILAN));
}
function odulluPencereIndeksi(ayar, dk) { return ayar.pencereler.findIndex(p => dk >= p.bas && dk < p.bit); }

// Ödülü hesaba yatırır. Her kullanıcı, her sayfada, her günün her aralığında yalnızca 1 kez ödül alır.
function odulVer(uid, sayfa, zamanMs, islemId, kaynak) {
    const ayar = odulluAyariOku();
    if (!ayar.aktif) return { ok: false, mesaj: 'Ödüllü reklam şu an kapalı.' };
    if (!ODULLU_SAYFALAR.includes(sayfa)) return { ok: false, mesaj: 'Geçersiz sayfa.' };
    const z = new Date(zamanMs);
    const pencere = odulluPencereIndeksi(ayar, istanbulDakikaToplam(z));
    if (pencere < 0) return { ok: false, mesaj: 'Ödül zaman aralığının dışında.' };
    const gun = istanbulGun(z), o = ayar.sayfalar[sayfa];
    return db.transaction(() => {
        if (db.prepare(`SELECT 1 FROM odullu_reklam_kayit WHERE islem_id = ?`).get(String(islemId))) return { ok: false, tekrar: true, mesaj: 'Bu işlem zaten işlendi.' };
        if (db.prepare(`SELECT 1 FROM odullu_reklam_kayit WHERE kullanici_id = ? AND sayfa = ? AND gun = ? AND pencere = ?`).get(uid, sayfa, gun, pencere)) return { ok: false, tekrar: true, mesaj: 'Bu aralığın ödülü zaten alındı.' };
        const u = db.prepare(`SELECT id, portfoy, son_guncelleme FROM kullanicilar WHERE id = ?`).get(uid);
        if (!u) return { ok: false, mesaj: 'Kullanıcı bulunamadı.' };
        let p = {}; try { p = JSON.parse(u.portfoy || '{}'); } catch (e) {}
        p[o.tur] = (Number(p[o.tur]) || 0) + o.miktar;
        // son_guncelleme 1 ms ileri: telefondaki eski portföy kaydı "bayat" sayılır ve ödülün üstüne yazamaz
        db.prepare(`UPDATE kullanicilar SET portfoy = ?, son_guncelleme = COALESCE(son_guncelleme, ?) + 1 WHERE id = ?`).run(JSON.stringify(p), Date.now(), uid);
        db.prepare(`INSERT INTO odullu_reklam_kayit (kullanici_id, sayfa, gun, pencere, tur, miktar, islem_id, kaynak, zaman) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(uid, sayfa, gun, pencere, o.tur, o.miktar, String(islemId), kaynak, Date.now());
        db.prepare(`INSERT INTO bildirim_gecmisi (kullanici_id, tur, baslik, govde, zaman, okundu) VALUES (?, 'odul', ?, ?, ?, 1)`)
            .run(uid, 'Reklam ödülü yattı 🎁', `${o.miktar.toLocaleString('tr-TR')}${o.tur === 'altin' ? ' gr' : ''} ${ODULLU_TURLER[o.tur]} hesabınıza eklendi.`, Date.now());
        return { ok: true, tur: o.tur, miktar: o.miktar, pencere, sayfa };
    })();
}

app.get('/api/reklam/durum', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    try {
        const uid = req.session.kullanici.id, ayar = odulluAyariOku(), simdi = new Date();
        const dk = istanbulDakikaToplam(simdi), gun = istanbulGun(simdi);
        const alinan = {}; ODULLU_SAYFALAR.forEach(s => { alinan[s] = [false, false, false]; });
        db.prepare(`SELECT sayfa, pencere FROM odullu_reklam_kayit WHERE kullanici_id = ? AND gun = ?`).all(uid, gun)
            .forEach(r => { if (alinan[r.sayfa]) alinan[r.sayfa][r.pencere] = true; });
        const sonraki = ayar.pencereler.find(p => p.bas > dk) || ayar.pencereler[0];
        const sayfalar = {}; ODULLU_SAYFALAR.forEach(s => { sayfalar[s] = { tur: ayar.sayfalar[s].tur, miktar: ayar.sayfalar[s].miktar, ad: ODULLU_TURLER[ayar.sayfalar[s].tur] }; });
        res.json({ basari: true, kullaniciId: uid, aktif: ayar.aktif, aktifPencere: ayar.aktif ? odulluPencereIndeksi(ayar, dk) : -1,
            pencereler: ayar.pencereler.map(p => ({ bas: dkYaz(p.bas), bit: dkYaz(p.bit) })), siradaki: dkYaz(sonraki.bas), alinan, sayfalar });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// SADECE test modunda (ADMOB_TEST=1): Google test reklamları imzalı onay göndermez, bu yüzden telefonun bildirimi kabul edilir.
app.post('/api/reklam/odul-al', (req, res) => {
    if (!req.session || !req.session.kullanici) return res.status(401).json({ basari: false });
    if (process.env.ADMOB_TEST !== '1') return res.status(403).json({ basari: false, mesaj: 'Bu uç yalnızca test modunda açıktır.' });
    const uid = req.session.kullanici.id;
    const r = odulVer(uid, String((req.body && req.body.sayfa) || ''), Date.now(), `test-${uid}-${Date.now()}-${Math.random()}`, 'test');
    res.json({ basari: r.ok, ...r });
});

// --- AdMob sunucu doğrulaması (SSV): Google'ın imzasını kontrol eder, ödülü yatırır ---
let _admobAnahtarGetirici = async () => {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
    try { const r = await fetch('https://www.gstatic.com/admob/reward/verifier-keys.json', { signal: ctrl.signal }); return (await r.json()).keys || []; }
    finally { clearTimeout(t); }
};
let _admobAnahtarlar = { zaman: 0, liste: [] };
async function admobAnahtarlariAl(zorla) {
    if (!zorla && _admobAnahtarlar.liste.length && Date.now() - _admobAnahtarlar.zaman < 12 * 3600 * 1000) return _admobAnahtarlar.liste;
    try { const l = await _admobAnahtarGetirici(); if (l.length) _admobAnahtarlar = { zaman: Date.now(), liste: l }; } catch (e) { console.error('[reklam] Google anahtarları alınamadı:', e.message); }
    return _admobAnahtarlar.liste;
}
function ssvImzaDogru(hamSorgu, anahtarlar) {
    const i = hamSorgu.indexOf('&signature=');
    if (i < 0) return false;
    const kalan = new URLSearchParams(hamSorgu.slice(i + 1));
    const imza = kalan.get('signature'), keyId = kalan.get('key_id');
    const anahtar = anahtarlar.find(k => String(k.keyId) === String(keyId));
    if (!imza || !anahtar) return false;
    try { return crypto.verify('sha256', Buffer.from(hamSorgu.slice(0, i)), anahtar.pem, Buffer.from(imza, 'base64url')); } catch (e) { return false; }
}
app.get('/api/reklam/ssv', async (req, res) => {
    try {
        const ham = String(req.originalUrl.split('?')[1] || '');
        if (ham.indexOf('&signature=') < 0) return res.status(200).send('ok');   // imzasız yoklama (AdMob panelindeki "URL'yi doğrula"): ödül yok
        let anahtarlar = await admobAnahtarlariAl(false);
        let dogru = ssvImzaDogru(ham, anahtarlar);
        if (!dogru) { anahtarlar = await admobAnahtarlariAl(true); dogru = ssvImzaDogru(ham, anahtarlar); }   // Google yeni anahtar yayınlamış olabilir
        if (!dogru) {
            if (!anahtarlar.length) { console.error('[reklam] SSV: Google anahtarları alınamadı, Google tekrar deneyecek.'); return res.status(500).send('anahtar yok'); }
            console.error('[reklam] SSV imzası geçersiz (ödül verilmedi).');
            return res.status(200).send('imza gecersiz');   // 200: AdMob doğrulaması geçsin; ama ÖDÜL VERİLMEZ
        }
        const q = new URLSearchParams(ham);
        const uid = Number(q.get('user_id')), zaman = Number(q.get('timestamp')), islem = q.get('transaction_id');
        let ozel = {}; try { ozel = JSON.parse(q.get('custom_data') || '{}'); } catch (e) {}
        if (!uid || !ozel.sayfa || !islem) return res.status(200).send('ok');   // AdMob panelindeki "URL'yi doğrula" denemesi gibi
        if (!Number.isFinite(zaman) || Date.now() - zaman > 3 * 3600 * 1000 || zaman - Date.now() > 5 * 60 * 1000) { console.error('[reklam] SSV zaman damgası kabul edilmedi.'); return res.status(200).send('eski'); }
        const r = odulVer(uid, String(ozel.sayfa), zaman, islem, 'ssv');
        console.log(`[reklam] SSV: kullanıcı ${uid} ${ozel.sayfa} -> ${r.ok ? 'ödül yattı' : r.mesaj}`);
        res.status(200).send('ok');
    } catch (e) { console.error('[reklam] SSV hatası:', e.message); res.status(500).send('hata'); }
});

// --- Yönetici: ödüllü reklam ayarları ---
app.get('/api/admin/odullu-reklam', adminZorunlu, (req, res) => {
    try {
        const bugun = istanbulGun(new Date());
        const sayim = db.prepare(`SELECT sayfa, COUNT(*) AS n FROM odullu_reklam_kayit WHERE gun = ? GROUP BY sayfa`).all(bugun);
        res.json({ basari: true, ayar: odulluAyariOku(), turler: ODULLU_TURLER, bugunVerilen: Object.fromEntries(sayim.map(r => [r.sayfa, r.n])) });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});
app.post('/api/admin/odullu-reklam', adminZorunlu, (req, res) => {
    const s = odulluAyariDogrula(req.body && req.body.ayar);
    if (s.hata) return res.status(400).json({ basari: false, mesaj: s.hata });
    try {
        db.prepare(`INSERT OR REPLACE INTO odullu_reklam_ayar (id, ayar) VALUES (1, ?)`).run(JSON.stringify(s.ayar));
        res.json({ basari: true, ayar: s.ayar });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// Aralık başlayınca üyelere bildirim (aralığın ilk 10 dakikası içinde, gün/aralık başına bir kez; hepsini almış olanlara gönderilmez)
function odulluBildirimleriniKuyrugaAl(simdi) {
    const ayar = odulluAyariOku();
    if (!ayar.aktif || !ayar.bildirim) return;
    simdi = simdi || new Date();
    const dk = istanbulDakikaToplam(simdi), gun = istanbulGun(simdi);
    ayar.pencereler.forEach((pc, i) => {
        if (dk < pc.bas || dk >= Math.min(pc.bas + 10, pc.bit)) return;
        const r = db.prepare(`INSERT OR IGNORE INTO push_isaret (anahtar, zaman) VALUES (?, ?)`).run(`odullu-${gun}-${i}-${pc.bas}`, Date.now());
        if (r.changes === 0) return;
        const alanlar = new Map();
        db.prepare(`SELECT kullanici_id, COUNT(*) AS n FROM odullu_reklam_kayit WHERE gun = ? AND pencere = ? GROUP BY kullanici_id`).all(gun, i).forEach(x => alanlar.set(x.kullanici_id, x.n));
        const uyeler = db.prepare(`SELECT id FROM kullanicilar WHERE son_guncelleme > ?`).all(Date.now() - 14 * 24 * 60 * 60 * 1000);
        let sayi = 0;
        uyeler.forEach(u => {
            if ((alanlar.get(u.id) || 0) >= ODULLU_SAYFALAR.length) return;
            pushKuyrugaEkle(u.id, 'odullu', 'Ödüllü reklam zamanı 🎁', `Varlıklar, Yatırım ve İlanlar sayfalarındaki reklamı izleyip ödül kazanın! (${dkYaz(pc.bas)} - ${dkYaz(pc.bit)})`);
            sayi++;
        });
        console.log(`[reklam] ödüllü reklam aralığı ${dkYaz(pc.bas)}: ${sayi} üyeye bildirim kuyruğa alındı`);
    });
}
setInterval(() => { try { odulluBildirimleriniKuyrugaAl(); } catch (e) { console.error('[reklam] Ödüllü bildirim:', e.message); } }, 30000);

// --- 🔧 FIREBASE CİHAZ TEŞHİSİ (iPhone'a Firebase konsolundan bildirim gitmiyorsa nedenini bulmak için) ---
// Uygulama, Firebase'den aldığı cihaz kimliğini buraya bildirir. Yönetici /api/admin/fcm-test adresiyle o cihaza test bildirimi atar
// ve Firebase'in verdiği hata kodunu görür.
db.prepare(`CREATE TABLE IF NOT EXISTS fcm_cihazlari (token TEXT PRIMARY KEY, platform TEXT, surum TEXT, ilk_zaman INTEGER, son_zaman INTEGER)`).run();
const _fcmKayitSayac = new Map();
app.post('/api/fcm-kaydet', (req, res) => {
    try {
        const ip = String(req.ip || ''), saat = Math.floor(Date.now() / 3600000), anahtar = ip + ':' + saat;
        const n = (_fcmKayitSayac.get(anahtar) || 0) + 1; _fcmKayitSayac.set(anahtar, n);
        if (_fcmKayitSayac.size > 5000) _fcmKayitSayac.clear();
        if (n > 30) return res.status(429).json({ basari: false });
        const b = req.body || {};
        const token = String(b.token || '').trim();
        if (!/^[A-Za-z0-9_:.\-]{60,400}$/.test(token)) return res.status(400).json({ basari: false });
        const platform = b.platform === 'ios' ? 'ios' : (b.platform === 'android' ? 'android' : 'diger');
        const surum = String(b.surum || '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 20);
        const simdi = Date.now();
        db.prepare(`INSERT INTO fcm_cihazlari (token, platform, surum, ilk_zaman, son_zaman) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(token) DO UPDATE SET son_zaman = excluded.son_zaman, surum = excluded.surum, platform = excluded.platform`).run(token, platform, surum, simdi, simdi);
        db.prepare(`DELETE FROM fcm_cihazlari WHERE token NOT IN (SELECT token FROM fcm_cihazlari ORDER BY son_zaman DESC LIMIT 200)`).run();
        console.log(`[fcm] cihaz kimliği kaydedildi (${platform}, sürüm ${surum || '?'})`);
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false }); }
});
app.get('/api/admin/fcm-cihazlar', adminZorunlu, (req, res) => {
    try {
        const liste = db.prepare(`SELECT token, platform, surum, ilk_zaman, son_zaman FROM fcm_cihazlari ORDER BY son_zaman DESC LIMIT 20`).all()
            .map(r => ({ platform: r.platform, surum: r.surum, ilkKayit: new Date(r.ilk_zaman).toISOString(), sonKayit: new Date(r.son_zaman).toISOString(), token: r.token }));
        res.json({ basari: true, sayi: liste.length, cihazlar: liste });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});
function fcmHataYorumu(kod) {
    return ({
        'messaging/third-party-auth-error': "Apple, Firebase'e yüklenen APNs anahtarını kabul etmedi. Firebase > Proje ayarları > Cloud Messaging > Apple uygulaması bölümünde ÜRETİM (Production) APNs anahtarı yüklü olmalı (TestFlight ve App Store sürümleri üretimi kullanır); Anahtar Kimliği (Key ID) ve Takım Kimliği (Team ID: U2B86KZ66J) doğru, anahtar da APNs için etkin olmalı.",
        'messaging/registration-token-not-registered': "Bu cihaz kimliği artık geçerli değil (uygulama silinip yeniden yüklenmiş olabilir). Uygulamayı açıp yeni kimliği bekleyin.",
        'messaging/invalid-registration-token': 'Cihaz kimliği hatalı yazılmış.',
        'messaging/invalid-argument': 'Cihaz kimliği ya da mesaj biçimi hatalı.',
        'messaging/mismatched-credential': "Sunucudaki Firebase hizmet hesabı anahtarı (FIREBASE_SERVICE_ACCOUNT) başka bir Firebase projesine ait.",
        'messaging/server-unavailable': 'Firebase şu an yanıt vermiyor, biraz sonra tekrar deneyin.'
    })[kod] || null;
}
app.get('/api/admin/fcm-test', adminZorunlu, async (req, res) => {
    try {
        const m = fcmAl();
        if (!m) return res.json({ basari: false, mesaj: 'Firebase gönderimi kapalı: FIREBASE_SERVICE_ACCOUNT tanımlı değil ya da geçersiz.' });
        let token = String(req.query.token || '').trim();
        if (!token) { const r = db.prepare(`SELECT token FROM fcm_cihazlari WHERE platform = 'ios' ORDER BY son_zaman DESC LIMIT 1`).get(); token = r ? r.token : ''; }
        if (!token) return res.json({ basari: false, mesaj: "Kayıtlı iPhone cihaz kimliği yok. Yeni iPhone sürümünü kurup uygulamayı açın, sonra tekrar deneyin. (Liste: /api/admin/fcm-cihazlar)" });
        try {
            const id = await m.send({ token, notification: { title: 'Firebase testi ✅', body: 'Bu bildirim sunucudan Firebase üzerinden geldi.' }, data: { tur: 'test' }, apns: { payload: { aps: { sound: 'default' } } } });
            res.json({ basari: true, mesajId: id, not: 'Firebase mesajı kabul etti. Telefonda bildirim görünmüyorsa sorun telefon tarafında (bildirim izni, Odak/Rahatsız Etme modu, eski sürüm).' });
        } catch (e) {
            const cevap = { basari: false, kod: e.code || null, mesaj: e.message, yorum: fcmHataYorumu(e.code) };
            if (e.code === 'messaging/third-party-auth-error') cevap.ipucu = `Sunucumuzun doğrudan Apple'a bildirim gönderirken kullandığı ve ÇALIŞAN anahtarın kimliği: ${process.env.APNS_KEY_ID || '(APNS_KEY_ID tanımlı değil)'}. Firebase'e (hem Development hem Production alanına) bu anahtarın dosyasını (AuthKey_${process.env.APNS_KEY_ID || 'KEYID'}.p8) ve bu Key ID ile Team ID U2B86KZ66J'yi yükleyin.`;
            res.json(cevap);
        }
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// --- 📣 YÖNETİCİ DUYURUSU: Firebase konsoluna ihtiyaç duymadan tüm üyelere (iPhone + Android) bildirim, zile de düşer ---
let _sonDuyuru = { anahtar: '', zaman: 0 };
app.post('/api/admin/duyuru', adminZorunlu, (req, res) => {
    try {
        const b = req.body || {};
        const temiz = (v, n) => String(v === undefined || v === null ? '' : v).replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
        const baslik = temiz(b.baslik, 60), govde = temiz(b.govde, 240);
        const hedef = b.hedef === 'ben' ? 'ben' : 'hepsi';
        if (!baslik || !govde) return res.status(400).json({ basari: false, mesaj: 'Başlık ve mesaj boş olamaz.' });
        if (b.onay !== true) return res.status(400).json({ basari: false, mesaj: 'Gönderim onaylanmadı.' });
        const anahtar = hedef + '|' + baslik + '|' + govde;
        if (hedef === 'hepsi' && _sonDuyuru.anahtar === anahtar && Date.now() - _sonDuyuru.zaman < 2 * 60 * 1000)
            return res.status(429).json({ basari: false, mesaj: 'Aynı duyuru 2 dakika içinde zaten gönderildi.' });
        const uyeler = hedef === 'ben'
            ? [{ id: req.session.kullanici.id }]
            : db.prepare(`SELECT id FROM kullanicilar LIMIT 20000`).all();
        uyeler.forEach(u => pushKuyrugaEkle(u.id, 'duyuru', baslik, govde));
        if (hedef === 'hepsi') _sonDuyuru = { anahtar, zaman: Date.now() };
        console.log(`[duyuru] "${baslik}" ${uyeler.length} üyeye kuyruğa alındı (${hedef})`);
        res.json({ basari: true, hedefUye: uyeler.length, not: sessizSaatMi() ? 'Gece saati (23:00-08:00): zile hemen düştü, telefona sabah 08:00\'de gidecek.' : 'Telefonlara birkaç saniye içinde gidecek, zile hemen düştü.' });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// --- 🔧 REKLAM GÜNLÜĞÜ (yalnız test modunda): telefon reklamın her adımını buraya yazar; yönetici okuyup sorunu bulur ---
db.prepare(`CREATE TABLE IF NOT EXISTS reklam_gunluk (id INTEGER PRIMARY KEY AUTOINCREMENT, zaman INTEGER, platform TEXT, olay TEXT, detay TEXT)`).run();
const _reklamGunlukSayac = new Map();
app.post('/api/reklam-gunluk', (req, res) => {
    try {
        if (process.env.ADMOB_TEST !== '1') return res.status(204).end();   // yayında günlük tutulmaz
        const ip = String(req.ip || ''), saat = Math.floor(Date.now() / 3600000), k = ip + ':' + saat;
        const n = (_reklamGunlukSayac.get(k) || 0) + 1; _reklamGunlukSayac.set(k, n);
        if (_reklamGunlukSayac.size > 5000) _reklamGunlukSayac.clear();
        if (n > 150) return res.status(429).json({ basari: false });
        const b = req.body || {};
        const olay = String(b.olay || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 40);
        if (!olay) return res.status(400).json({ basari: false });
        const platform = b.platform === 'ios' ? 'ios' : (b.platform === 'android' ? 'android' : 'diger');
        let detay = ''; try { detay = JSON.stringify(b.detay === undefined ? null : b.detay).slice(0, 700); } catch (e) {}
        db.prepare(`INSERT INTO reklam_gunluk (zaman, platform, olay, detay) VALUES (?, ?, ?, ?)`).run(Date.now(), platform, olay, detay);
        db.prepare(`DELETE FROM reklam_gunluk WHERE id NOT IN (SELECT id FROM reklam_gunluk ORDER BY id DESC LIMIT 400)`).run();
        res.json({ basari: true });
    } catch (e) { res.status(500).json({ basari: false }); }
});
app.get('/api/admin/reklam-gunluk', adminZorunlu, (req, res) => {
    try {
        const platform = req.query.platform === 'ios' || req.query.platform === 'android' ? req.query.platform : null;
        const satirlar = db.prepare(`SELECT zaman, platform, olay, detay FROM reklam_gunluk ${platform ? 'WHERE platform = ?' : ''} ORDER BY id DESC LIMIT 60`).all(...(platform ? [platform] : []))
            .map(r => `${new Date(r.zaman + 3 * 3600 * 1000).toISOString().slice(11, 19)} ${r.platform} ${r.olay} ${r.detay}`);
        res.json({ basari: true, not: 'Saat Türkiye saatidir. En yeni satır en üstte. Sadece iPhone için: ?platform=ios', sayi: satirlar.length, satirlar });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// 🧹 ADMIN: Sahipsiz krediler = hiçbir varlığa bağlı olmayan (icra olmayan) krediler. Varsayılan SADECE listeler.
// Silmek için adresin sonuna ?uygula=1 ekleyin.
app.get('/api/admin/yetim-krediler', adminZorunlu, (req, res) => {
    try {
        const uygula = req.query.uygula === '1';
        const sonuc = [];
        db.prepare(`SELECT id, adsoyad, email, portfoy FROM kullanicilar`).all().forEach(u => {
            let p; try { p = JSON.parse(u.portfoy || '{}'); } catch (e) { return; }
            const yetim = (p.krediler || []).filter(kr => kr && kr.kalanBorc > 0 && !kr.icradanKalanBorc &&
                !(p.varliklar || []).some(v => v && v.krediID && String(v.krediID) === String(kr.id)));
            if (yetim.length === 0) return;
            sonuc.push({ uye: u.adsoyad, email: u.email, krediler: yetim.map(k => ({ isim: k.isim, kalanBorc: Math.round(k.kalanBorc), aylikTaksit: Math.round(k.taksit || 0) })) });
            if (uygula) {
                const idler = new Set(yetim.map(k => String(k.id)));
                p.krediler = p.krediler.filter(k => !(k && idler.has(String(k.id))));
                p.kredi = p.krediler.reduce((t, k) => t + (k.kalanBorc || 0), 0);
                p.taksit = p.krediler.reduce((t, k) => t + (k.icradanKalanBorc ? 0 : (k.taksit || k.taksitTutu || 0)), 0);
                if (p.krediler.length === 0) { p.kredi = 0; p.taksit = 0; }
                db.prepare(`UPDATE kullanicilar SET portfoy = ? WHERE id = ?`).run(JSON.stringify(p), u.id);
            }
        });
        res.json({ basari: true, uygulandi: uygula, etkilenenUye: sonuc.length, ayrinti: sonuc,
                   not: uygula ? 'Sahipsiz krediler silindi.' : 'Henüz hiçbir şey silinmedi. Silmek için adresin sonuna ?uygula=1 ekleyin.' });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// 🔐 ADMIN: Eski düz metin şifreli hesaplar. Varsayılan SADECE listeler (şifreleri göstermez).
// ?uygula=1 eklenirse yönetici HARİÇ bu hesapların şifresi geçersiz kılınır; üyeler "Şifremi unuttum" ile yeni şifre alır.
function duzSifreliHesaplar() {
    return db.prepare(`SELECT id, adsoyad, email, kadi, sifre FROM kullanicilar`).all().filter(r => !String(r.sifre || '').startsWith('scrypt$'));
}
function duzSifreSayisiniYaz() {
    try {
        const n = duzSifreliHesaplar().length;
        if (n > 0) console.log(`[güvenlik] ${n} hesapta eski düz metin şifre var (üye giriş yapınca otomatik şifrelenir). Liste için: /api/admin/duz-sifreler`);
    } catch (e) {}
}
app.get('/api/admin/duz-sifreler', adminZorunlu, (req, res) => {
    try {
        const uygula = req.query.uygula === '1';
        const liste = duzSifreliHesaplar().map(r => ({
            id: r.id, uye: r.adsoyad, email: r.email,
            yonetici: String(r.kadi || r.email || '').trim().toLowerCase() === String(ADMIN_EMAIL).trim().toLowerCase()
        }));
        let gecersiz = 0;
        if (uygula) {
            liste.filter(x => !x.yonetici).forEach(x => {
                db.prepare(`UPDATE kullanicilar SET sifre = ? WHERE id = ?`).run(sifreHashle(crypto.randomBytes(24).toString('hex')), x.id);
                gecersiz++;
            });
        }
        res.json({ basari: true, uygulandi: uygula, duzSifreliHesap: liste.length, sifresiGecersizKilinan: gecersiz, hesaplar: liste,
            not: uygula ? 'Yönetici hariç hesapların eski şifresi geçersiz kılındı; üyeler "Şifremi unuttum" ile yeni şifre alabilir.'
                        : 'Henüz hiçbir şey değişmedi. Yönetici hesabı giriş yaptığında otomatik şifrelenir. Diğerleri için ?uygula=1 ekleyin.' });
    } catch (e) { res.status(500).json({ basari: false, mesaj: e.message }); }
});

// 👥 ADMIN: Üye listesi
app.get('/api/admin/uyeler', adminZorunlu, (req, res) => {
    try {
        const uyeler = db.prepare(`
            SELECT k.id, k.adsoyad, k.email, k.tarih AS kayit_tarihi,
                   k.sozlesme_onay_tarihi, k.sozlesme_versiyon,
                   (SELECT COUNT(*) FROM giris_kayitlari g WHERE g.kullanici_id = k.id) AS giris_sayisi,
                   (SELECT MAX(g.giris_tarihi) FROM giris_kayitlari g WHERE g.kullanici_id = k.id) AS son_giris,
                   (SELECT MAX(g.son_aktif) FROM giris_kayitlari g WHERE g.kullanici_id = k.id) AS son_aktif,
                   (SELECT COALESCE(SUM(g.son_aktif - g.giris_tarihi), 0) FROM giris_kayitlari g WHERE g.kullanici_id = k.id) AS toplam_sure
            FROM kullanicilar k
            ORDER BY k.id DESC
        `).all();
        res.json({ basari: true, uyeler, simdi: Date.now() });
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});

// 🗑️ ADMIN: Üye sil
app.post('/api/admin/uye-sil', adminZorunlu, (req, res) => {

    const id = Number(req.body.id);
    if (!id) return res.status(400).json({ basari: false, mesaj: 'Geçersiz üye!' });

    try {
        const hedef = db.prepare(`SELECT id, email, kadi FROM kullanicilar WHERE id = ?`).get(id);
        if (!hedef) return res.status(404).json({ basari: false, mesaj: 'Üye bulunamadı!' });

        const hedefMail = String(hedef.kadi || hedef.email || '').trim().toLowerCase();
        if (hedef.id === req.session.kullanici.id || hedefMail === ADMIN_EMAIL) {
            return res.status(400).json({ basari: false, mesaj: 'Admin hesabı silinemez!' });
        }

        db.transaction(() => {
            db.prepare(`DELETE FROM ilanlar WHERE kullanici_id = ?`).run(id);
            ilanCacheTemizle();
            db.prepare(`DELETE FROM giris_kayitlari WHERE kullanici_id = ?`).run(id);
            db.prepare(`DELETE FROM push_tokenlari WHERE kullanici_id = ?`).run(id);
            db.prepare(`DELETE FROM push_kuyrugu WHERE kullanici_id = ?`).run(id);
            db.prepare(`DELETE FROM bildirim_gecmisi WHERE kullanici_id = ?`).run(id);
            db.prepare(`DELETE FROM bildirimler WHERE kullanici_id = ?`).run(id);
            db.prepare(`DELETE FROM odullu_reklam_kayit WHERE kullanici_id = ?`).run(id);
            db.prepare(`DELETE FROM kullanicilar WHERE id = ?`).run(id);
        })();

        res.json({ basari: true, mesaj: 'Üye silindi.' });
    } catch (err) {
        res.status(500).json({ basari: false, mesaj: err.message });
    }
});
io.on('connection', (socket) => {
    console.log('Bir kullanıcı socket üzerinden bağlandı:', socket.id);
    socket.on('disconnect', () => {
        console.log('Bir kullanıcı socket bağlantısını kesti:', socket.id);
    });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, '0.0.0.0', () => {
    console.log(`Sunucumuz ${PORT} portunda ve çevrimdışı motor aktif şekilde çalışıyor.`);
}).on('error', (err) => {
    console.error("SUNUCU AÇILAMADI HATA ŞU:", err);
});
