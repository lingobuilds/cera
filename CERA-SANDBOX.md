# Cera ikinci beyin ve yedi ajan denetimi

## Güncel ölçüm · 7859e0a

Windows ve Node 24.16.0 üzerinde aynı derlemeyle üç kez `node scripts/measure-memory.mjs` çalıştırıldı. Her hücrede sırasıyla ilk kontrol, on kontrol ve on kontrol artı bir kayıt için toplam MCP tokenı yer alıyor.

| Yöntem | Koşu 1 | Koşu 2 | Koşu 3 | Ortanca |
|---|---:|---:|---:|---:|
| Her seferinde harita ve tablet | 1.459 / 10.448 / 10.487 | 1.458 / 10.439 / 10.477 | 1.463 / 10.471 / 10.510 | 1.459 / 10.448 / 10.487 |
| Harita ve revizyon değişince tablet | 1.459 / 5.693 / 5.732 | 1.458 / 5.662 / 5.703 | 1.463 / 5.686 / 5.727 | 1.459 / 5.686 / 5.727 |
| Standart özet | 612 / 912 / 952 | 610 / 911 / 952 | 612 / 915 / 954 | 612 / 912 / 952 |
| Lite özet | 269 / 569 / 1.119 | 267 / 568 / 1.120 | 269 / 572 / 1.122 | 269 / 569 / 1.120 |

30 proje ve 12 görev içeren Türkçe senaryoda 4. ve 8. kontrolden önce karar güncellendi. Lite, on kontrolde tekrarlanan harita ve tablet okumasına göre **%94,6**, revizyon kontrolüne göre **%90,0** daha az token kullandı. Oranlar sütun ortancalarından hesaplandı. Özetler daha az ayrıntı taşıyor. İlk araç listesi, gerektiğinde yenilenen liste, araç adı, JSON parametreleri ve metin yanıtları `o200k_base` ile sayıldı. Modelin cevabı, hesap kotası ve fatura ölçülmedi.

Yedi istemcili `node scripts/scale-memory.mjs` koşusunda 100, 1.000 ve 10.000 kaydın tamamı doğrulandı. 10.000 notta 9.986 kayıt arşivdeydi. Değişmeyen kaynakları izleme senaryosunda 24.878 yerine 4.763 token kullanıldı (%80,9 azalma).

## Önceki ölçüm · Hafif mod

Başlangıç `db7ac02` · Yeni uygulama `7928a49` · Windows, Node 24.16.0

- **43/43 test geçti.** Yedi geçici ajan yapılandırması tek araçla açıldı. İstemciler tam listeyi yenileyip dört aracı gördü. Gerçek kullanıcı profillerine kurulum yapılmadı.
- **140/140 yazma korundu.** Son koşuda 14 aktif, 126 arşiv kaydı ve 7 tamamlanmış devir vardı. Yedi süreç aynı ortak görevi istediğinde tek sahip seçildi. Başka bir süreç bırakılan işi devraldı.
- Aynı yazarın art arda yedi özdeş denemesi tek kimliğe bağlandı. Ayrı yazar ve açıkça kapatılan notlar korundu. Kısa yol 60 saniyeyle sınırlı.
- Türkçe sorguyla İngilizce arşiv notu bulundu. Eşleştirme 18 yerel kavram grubuyla sınırlı. Sunucu yeniden başlatıldığında önceki karşılaştırma kaybolursa yeni özet dönüyor.
- Chrome'da masaüstü ve mobil sayaç, görev sahibi, çalışma durumu ve yinelenen kayıt uyarısı kontrol edildi.

| Aynı örnek projede ölçülen MCP tokenları | İlk okuma | 10 kontrol | 10 kontrol ve 1 kayıt |
|---|---:|---:|---:|
| Önceki sürüm, her seferinde harita ve tablet | 1.519 | 10.466 | 10.509 |
| Önceki sürüm, yalnızca başlangıçta ve revizyon değişince tablet | 1.519 | 5.714 | 5.758 |
| Yeni standart mod, özet ve değişiklikler | 645 | 942 | 986 |
| Yeni hafif mod, özet ve değişiklikler | 251 | 548 | 1.137 |

Hafif modda ilk okuma %83,5 küçüldü. On kontrolde kazanç, iki eski okuma yöntemine göre %94,8 ve %90,4 oldu. Kayıt için tüm araçları açınca bu oranlar %89,2 ve %80,3 oldu. Yazma beklenen oturumlarda standart mod daha ucuzdu.

[Ölçüm betiği](scripts/measure-memory.mjs) derleme sonrası `node scripts/measure-memory.mjs` ile çalışır. Geçmiş sürümü karşılaştırmak için ilk argüman olarak ayrı derlenmiş eski `dist/cli.js` yolu verilir. Rastgele kimliklere göre küçük farklar oluşabilir.

30 proje ve 12 görevde aynı oturumun 4. ve 8. kontrollerinden önce karar değiştirildi. Betik tercih, son karar, ilk görev ve iki güncellemeyi doğruladı. Özet daha az ayrıntı içeriyor. Modelin görevi uygulaması ve hesap kotası ölçülmedi. Sayım, her araç listesini bir kez, çağrı adlarını, JSON parametrelerini ve yanıt metinlerini kapsıyor. Hafif moddan çıkışta yenilenen liste de dahil. Yerel sayacın ilk yüklemesi ayrıca gecikme yaratabiliyor.

## Önceki denetim

29 Aralık 2026 · Windows · Node 24.16.0 · Başlangıç `53ce6ba` · Son sürüm `372f59b`

**Sonuç** · Yedi bağımsız MCP sürecinde kayıtlar korundu ve görevler doğru alıcıya gitti. Yoğun örnekte ilk okuma %68,6 küçüldü. Her kullanımda %90 tasarruf iddiası doğrulanmadı.

## İnsanlar ne kazanıyor?

Bu maddeler araştırma ve uygulama örneklerinden çıkarılan ihtiyaçlardır. Tercih oranlarını gösteren bir anket sıralaması yok.

- **Tekrar anlatma yükünü azaltmak.** Profil, proje ve görev bilgilerini ayırmak önemli. Cera artık kısıtlı profil alanında en yeni tercihlere öncelik veriyor. [Jones ve diğerleri, CHI 2025](https://hcirxiv.org/2025.chi-ea.662/)
- **Kaldığı yerden devam etmek ve işi devretmek.** Biten işler otomatik özetten düşüyor. Yoğun yazmada açık adımlar daha uzun süre korunuyor. Atanan görevler sayfalanıyor. [Anthropic, uzun süreli ajanlar](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)
- **Önceki çalışmayı yeniden kullanmak.** `[[kasa]]` sorgusu bu bağlantıyı içeren kayıtları buluyor. Kaydetme yanıtındaki `tablet#kimlik` ile arşivdeki özgün not çağrılabiliyor. [Forte Labs](https://fortelabs.com/blog/the-7-benefits-of-building-a-second-brain/)
- **Gereken kadar bilgi okumak.** Harita sayfası 960 karakterle sınırlı. Önce görev ve proje özeti, sonra istenen ayrıntı geliyor. [Anthropic, bağlam yönetimi](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)

## Sandbox bulguları

- **40/40 test geçti.** `npm run test:dev` derlemeyi ve [yedi süreç testini](src/tests/sandbox.test.ts) içeriyor. Ayrı geçici profil, ajan ayarları ve Cera dizini kullanıldı.
- **7/7 yapılandırma doğrulandı.** Claude Code, Claude Desktop, Codex, Cursor, Antigravity, Gemini CLI ve Windsurf için geçici ayarlar bağlandı ve kaldırıldı. Her süreç dört MCP aracı sundu. Gerçek uygulamaların model davranışları ve hesap limitleri ölçülmedi.
- **140/140 yazma geri okundu.** Son tam koşuda 13 aktif ve 127 arşiv kaydı vardı. Metin, kimlik ve revizyon kontrolünde kayıp veya tekrar çıkmadı. En eski arşiv kaydı kimliğiyle bulundu.
- **7/7 görev devri tamamlandı.** Her istemci kendi görevini gördü. 169 işlemin sayacı ve etkinlik günlüğü uyuştu. Gerçek bir ajanın görevi üstlenmesi, ilgili sayfayı okumasına bağlı.
- **Kesintiler ve saklama.** Arşivleme sırasında süreç kesintisi, tekrar yazma, bozuk dosya, kilit, yuva, mühürleme, revizyon farkı ve Türkçe arama testleri geçti. Örnek tablet 0, 7, 14 ve 21. günlerde 86°, 43°, 21° ve 11° ölçüldü.
- **Chrome ve CLI.** Memory, Agents ve Usage yedi ekran boyutunda kontrol edildi. Panelde 43 sonucun tamamına ulaşıldı. Mobilde en eski kayıt açıldı. Taslak, yeniden deneme, görev kapatma ve CLI sayfalama kontrolleri geçti.

## Token ölçümü

Aynı Türkçe örnek dosyalarda 30 proje, bir profil ve tek projede 12 açık görev kullanıldı. `js-tiktoken 1.0.21` ile `o200k_base` sayımı yapıldı. Ölçüm aracı geçici dizine kuruldu.

| Ölçüm | Önce | Sonra |
|---|---:|---:|
| İlk harita yanıtı | 1.894 | 281 |
| Bir proje açılışı | 1.010 | 630 |
| İki yanıtın toplamı | 2.904 | 911 |
| Dört araç tanımı, ayrı JSON | 528 | 547 |
| Tanımlar bir kez eklenirse | 3.432 | 1.458 |

- İlk yanıt daha az içerik taşıyor. Haritanın sekiz sayfası 2.205 token tuttu. 30 proje ve 12 görevin tamamı bulundu. Ayrı arama denemesinde 40 kayıt altı sayfadan geri okundu.
- Tek notlu örnekte iki yanıt 108, Markdown dosyası 283 tokendı. Araç tanımları da yüklenirse doğrudan dosya okumak daha ucuz olabilir. Usage sabit varsayımlarla tahmin yapıyor. Gerçek maliyet istemciye, önbelleğe ve modele bağlı.
- Arama sözcük ve açık bağlantı temelli. Mühür varsayılan haritada gizler, erişimi engellemez. Sayfalar kayıtlar değiştikçe kayabilir. Uzun süre görünür kalması gereken işleri görev olarak atamak daha güvenilir.
- Çalışan kullanıcı oturumları kapatılmadı. Kod yeni başlatılan MCP ve panel süreçlerinde yüklenir.
