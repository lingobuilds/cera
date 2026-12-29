# Cera token ölçümleri ve üç yerel MCP sunucusuyla karşılaştırma

## v0.1.1 · Aynı projeyi tekrar kontrol etmenin maliyeti

**Cera Lite, 10 kontrolde 10.448 yerine 569 MCP tokenı kullandı (%94,6 azalma).** Karşılaştırma aynı Cera sürümünde her kontrolde haritayı okuyup tableti açan yöntemle yapıldı. Haritayı her seferinde okuyup tableti yalnızca ilk okumada ve revizyon değiştiğinde açan yönteme göre azalma **%90,0** oldu.

Türkçe test ortamında 30 proje ve 12 görev vardı. Betik aynı projeyi 10 kez kontrol etti, 4. ve 8. kontrollerden önce kararı güncelledi. İlk okumada tercihin, son kararın ve ilk görevin, sonraki okumalarda iki güncellemenin yanıtta bulunduğunu doğruladı.

| Yöntem | İlk kontrol | 10 kontrol | 10 kontrol + 1 kayıt |
|---|---:|---:|---:|
| Her seferinde harita ve tablet | 1.459 | 10.448 | 10.487 |
| Harita ve revizyon değişince tablet | 1.459 | 5.686 | 5.727 |
| Standart özet ve değişiklikler | 612 | 912 | **952** |
| Lite özet ve değişiklikler | **269** | **569** | 1.120 |

Her hücre üç koşunun ortanca token sayısını gösterir. İlk kontrol 10 kontrole dahildir. Tasarruf oranı, iki ortanca arasındaki farkın karşılaştırılan yöntemin ortancasına bölünmesiyle hesaplandı. Örneğin `(10.448 − 569) / 10.448 × 100 ≈ %94,6`.

Özetler tam okumadan daha az ayrıntı taşır. Kayıt eklenen senaryoda standart mod daha az token kullandı çünkü Lite diğer araçları açarken araç listesini yeniden yükledi. Sayım `o200k_base` ile araç listelerini, çağrı adlarını, JSON parametrelerini ve metin yanıtlarını kapsar. Modelin ürettiği yanıt, fatura ve kota tüketimi ölçülmedi.

[Üç koşunun ham sonuçları](CERA-SANDBOX.md) · [Ölçüm betiği](scripts/measure-memory.mjs) · [v0.1.1 kaynak kodu](https://github.com/lingobuilds/cera/tree/v0.1.1)

Tekrarlamak için v0.1.1 kaynak dizininde `npm ci` ve `npm run build` çalıştırın. Ardından `node scripts/measure-memory.mjs` komutunu ek argüman vermeden üç kez çalıştırın. Rastgele kayıt kimlikleri küçük farklar yaratabilir.

## v0.1.1 · Yedi istemciyle değişmeyen notları izleme

Yedi MCP istemcisinin her biri kendi 12 notunu ilk kez kimlikleriyle okudu. Sonraki dokuz kontrolde aynı notlar değişmedi. [Ölçek betiği](scripts/scale-memory.mjs) ilk okumayı iki yönteme de ekledi. Tam okuma için revizyonsuz yanıtın ölçülen maliyetini dokuz kez saydı. İzleme için dokuz gerçek `since` çağrısının her birinde `=` yanıtını doğruladı.

| Doğrulanan not | Arşivde | Tam okuma (token) | İzleme (token) | Okuma tasarrufu |
|---:|---:|---:|---:|---:|
| 100/100 | 84 | 24.990 | 4.794 | %80,8 |
| 1.000/1.000 | 985 | 24.961 | 4.810 | %80,7 |
| 10.000/10.000 | 9.986 | 24.878 | 4.763 | **%80,9** |

Bu tablo yedi istemcinin toplam okuma maliyetini gösterir. Yazma çağrıları ve araç şemaları hariçtir. Betik tüm notların kimliklerini, metinlerini ve revizyonlarını kontrol etti. Ayrıca v0.1.1 için yerel otomatik testlerin tamamı geçti (**55/55**).

## Önceki ölçümler · Cera ve üç yerel MCP sunucusu

Aşağıdaki Obsidian (MCPVault), Basic Memory ve MCP Memory sonuçları 48 notun yazılıp tam metinlerinin aranmasına aittir. Bu karşılaştırma v0.1.1 için yeniden çalıştırılmadı. Yukarıdaki %94,6 ve %80,9 oranları Cera içindeki farklı okuma yöntemlerini karşılaştırır.

### Toplu işlemler ve sürüm izleme · 29 Aralık 2026

Cera `cdf01ab` standart modda çalıştı. Aynı [ölçüm betiği](scripts/compare-memory.mjs) ve rakip sürümlerle boş dizinlerde 48 tekil yazma ve tam not arama testi tekrarlandı. Daha kısa yazma ve tekil arama yanıtlarıyla Cera'nın maliyeti `8383c3c` sürümüne göre toplu düzende **%12,8**, ayrı notlarda **%12,4** daha düştü (araç şeması 518 → 485 token; tablo toplamlarına dahil değil).

| Cera (`8383c3c` → `cdf01ab`) | Toplu, 3 × 16 | Ayrı, 48 × 1 |
|---|---:|---:|
| Yazma | 3.678 → 3.550 | 3.606 → 3.415 |
| Tam not arama | 3.930 → 3.082 | 3.751 → 3.031 |
| Toplam token | 7.608 → 6.632 | 7.357 → 6.446 |
| Önceki Cera'ya göre düşüş | %12,8 | %12,4 |
| İlk ölçüme (`4f63a55`) göre düşüş | %15,0 | %32,8 |

| Rakip | Toplu token | Cera tasarrufu | Ayrı token | Cera tasarrufu |
|---|---:|---:|---:|---:|
| Obsidian (MCPVault) | 11.101 | %40,3 | 10.426 | %38,2 |
| Basic Memory | 12.008 | %44,8 | 11.679 | %44,8 |
| MCP Memory | 42.768 | %84,5 | 11.388 | %43,4 |

Basic Memory'nin çevrimdışı indeks uyarısı çıkarıldığında Cera'nın avantajı toplu düzende **%35,5**, ayrı düzende **%35,2**. Tek seferlik yazma ve tam arama iş yükünde genel bir %80 eşiği hâlâ yok; bu senaryoda %80 üstü tasarruf yalnızca toplu düzende MCP Memory karşısında görüldü. 48/48 kısa not (toplu düzende 21 arşiv kaydı dahil), 4/4 uzun not (220–900 karakter), 6/6 yerel sözlük eşleşmesi ve 0 özet tekrarı korundu.

### Yedi MCP süreciyle ölçek ve tekrarlı izleme

Yeni [ölçek betiği](scripts/scale-memory.mjs), yedi bağımsız `cera mcp` sürecini aynı geçici dizinde çalıştırarak tek tablette 100, 1.000 ve 10.000 kaydı 128'li toplu çağrılarla yazdı; ardından aktif ve arşiv kayıtlarının sayısını, benzersiz revizyonlarını ve tam metinlerini doğruladı. Her ajan kendi 12 kaydını önce kimlik listesiyle okuyup `@watch` tutamacı aldı, sonra değişmeyen aynı 12 kaydı `since` ile toplam 10 kez kontrol etti ve revizyonsuz tam okumayla karşılaştırdı.

| Toplam not | Arşivlenen | Doğrulanan | Yazma çağrısı | Yazma tokenı | Tam okuma (10 kontrol) | `@watch` + `since` (10 kontrol) | Tekrarlı okuma tasarrufu |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 84 | 100/100 | 7 | 3.421 | 24.852 | 4.719 | %81,0 |
| 1.000 | 984 | 1.000/1.000 | 14 | 33.087 | 24.940 | 4.798 | %80,8 |
| 10.000 | 9.985 | 10.000/10.000 | 84 | 339.047 | 24.893 | 4.769 | %80,8 |

- %80,8–%81,0 tasarruf yalnızca aynı sabit kayıt kümesinin değişmediği tekrarlı okumalarda geçerlidir; yazma tokenları ve yeni eklenen notların okunması ayrı kalır.
- Aktif tablet ve yeni arşiv satırlarına SHA-256 bütünlük doğrulaması eklendi. İsteğe bağlı yerel `~` MiniLM araması kurulu ortamda 3/3 TR→EN sorguda beklenen kaydı ilk sırada getirdi; model yoksa uyarıyla yerel anahtar sözcük aramasına dönüyor.
- 50/50 otomatik test geçti.

## Düzeltme sonrası · 29 Aralık 2026

Cera `8383c3c` standart modda çalıştı. İlk [ölçüm betiğini](scripts/compare-memory.mjs) ve üç rakibin sürümlerini değiştirmeden testi boş dizinlerde tekrarladım. Her düzende 48 notu tek tek yazıp her birinin tam metnini anahtarıyla bulmanın maliyetini saydım. Araç tanımları ve ek doğrulama okumaları hariç.

En büyük kazanç ayrı notlarda görüldü. Özet tekrarları kalkınca yalnızca arama maliyeti **%37,5**, yazma dahil toplam maliyet **%23,3** düştü.

| Cera | Toplu, 3 × 16 | Ayrı, 48 × 1 |
|---|---:|---:|
| Yazma, önce → sonra | 3.704 → 3.678 | 3.593 → 3.606 |
| Tam not arama, önce → sonra | 4.096 → 3.930 | 6.001 → 3.751 |
| Toplam token | 7.800 → 7.608 | 9.594 → 7.357 |
| Önceki Cera'ya göre düşüş | %2,5 | %23,3 |
| Aynı notu iki kez gösteren aramalar | 3 → 0 | 48 → 0 |

| Rakip | Toplu token | Cera tasarrufu | Ayrı token | Cera tasarrufu |
|---|---:|---:|---:|---:|
| Obsidian (MCPVault) | 11.149 | %31,8 | 10.474 | %29,8 |
| Basic Memory | 12.008 | %36,6 | 11.679 | %37,0 |
| MCP Memory | 42.768 | %82,2 | 11.388 | %35,4 |

Basic Memory'nin çevrimdışı indeks uyarısı çıkarıldığında Cera'nın avantajı toplu düzende %26,0, ayrı düzende %26,1. Sayılar MCP metin tokenlarıdır. Rastgele kimlik ve yol uzunlukları küçük farklar yaratabilir.

- Dört sistem iki düzende de yeniden başlatma sonrası 48/48 kısa notu korudu. Cera toplu düzende 21 arşiv kaydını da buldu.
- 220, 221, 480 ve 900 karakterlik notların her birini tek çağrıda yazdım. Cera'dan eksiksiz dönen not sayısı **1/4 → 4/4** oldu. Diğer üç sunucuda sonuç yine 4/4. Cera tam metni saklıyor, önizlemeyi kısa tutuyor. Önceden kesilmiş içerik bu değişiklikle geri gelmez.
- Cera'nın genel aramasında doğru kodu getiren yakın anlamlı sorgular **0/6 → 6/6**. Asıl sözcük ve Türkçe karaktersiz biçimi yine 6/6. Diğer sunucular metin modunda sırasıyla 0/6, 6/6 ve 0/6. Altı örnek de yerel sözlükte bulunuyor. Bu ölçüm serbest anlam çıkarımını veya sözlük dışı kelimeleri sınamıyor.
- 46/46 otomatik test geçti. Yedi MCP sürecinin 140 kaydı korundu, yedi görev tamamlandı. Chrome'da ayrı bir geçici panelde ilk not ve ek not alanlarında 300 karakterlik metinlerin son kodları doğrulandı.

## İlk ölçüm · Düzeltmelerden önce

29 Aralık 2026 · Windows · Node 24.16.0 · Python 3.14 · Cera `4f63a55`, standart mod

**48 kaydı tek tek yazıp her birini anahtarıyla arayarak tam metnini alma** maliyetini ölçtüm. Cera, aynı projedeki notlar bir arada tutulduğunda en fazla avantaj sağladı. %80 eşiğini yalnızca toplu düzende MCP Memory karşısında geçti.

| Rakip | 3 proje × 16 not, Cera 7.800 token | 48 ayrı not, Cera 9.594 token |
|---|---:|---:|
| Obsidian kasası, MCPVault 0.20.0 | 11.101 · %29,7 tasarruf | 10.426 · %8,0 |
| Basic Memory 1.1.0 | 12.008 · %35,0 | 11.679 · %17,9 |
| MCP Memory 2.2.4 | 42.768 · %81,8 | 11.388 · %15,8 |

Araç tanımları hariç, doğrudan istek ve yanıtlar dahil. Basic Memory çevrimdışı çalışırken metin aramasına anlamsal indeks uyarısı ekledi. O satırı çıkarıp aynı yanıtları tekrar sayınca 1.728 token düştü. Bu durumda Basic Memory karşısında tasarruf sırasıyla **%24,1 ve %3,6** oldu.

### Bilginin korunması

- Dört sunucuda da her iki düzende yeniden başlatma sonrası **48/48** kısa metin birebir okundu. Cera'da toplu düzende 21'i arşive taşındı. Benzersiz anahtar aramalarının 48'i de beklenen sürüm kodunu ilk yanıtta döndürdü.
- 220 karakterlik kontrol metni hepsinde korundu. **221, 480 ve 900 karakterlik** tek satırları ayrı ayrı tek çağrıda yazınca Cera, belgelenmiş 220 karakter sınırını aşan üçünü de başarı bildirerek kesti. Sondaki karar kodları tam kimlikle geri okumada yoktu. 221 karakterlik örnekte disk kaydı da kesikti. Diğerleri dört metni de sakladı.
- Test istemcisi metinleri kelime sınırlarından bölüp kayıt kimlikleriyle sırayla okuyunca Cera'da 4/4 metin birleşti. Bu işlem otomatik yapılmıyor. Ek çağrılar ana tabloya dahil değil.
- Altı Türkçe sözcüğün kendisiyle tüm sistemler 6/6 sonuç verdi. Türkçe karakterler sadeleştirilince Cera 6/6, diğerleri 0/6 buldu. Yakın anlamlı farklı sözcüklerle altı denemede hiçbiri doğru kodu döndürmedi. Bunlar genel metin araması sonuçları. Anlamsal arama ve modelin yanıt kalitesi ölçülmedi.

### Token dökümü

| Düzen | Sistem | 48 yazma | 48 kod araması | 48 tam not, arama dahil | Araç listesi × 1 |
|---|---|---:|---:|---:|---:|
| Toplu | Cera | 3.704 | 4.096 | 4.096 | 518 |
| Toplu | MCPVault | 3.397 | 4.724 | 7.704 | 2.724 |
| Toplu | Basic Memory | 5.860 | 6.148 | 6.148 | 7.744 |
| Toplu | MCP Memory | 6.272 | 36.496 | 36.496 | 3.452 |
| Ayrı | Cera | 3.593 | 6.001 | 6.001 | 518 |
| Ayrı | MCPVault | 3.172 | 4.274 | 7.254 | 2.724 |
| Ayrı | Basic Memory | 5.531 | 6.148 | 6.148 | 7.744 |
| Ayrı | MCP Memory | 6.632 | 4.756 | 4.756 | 3.452 |

Yalnızca kod gerektiğinde ayrı notlarda Cera'nın aramaları MCPVault'tan %40,4, MCP Memory'den %26,2 daha pahalıydı. Cera 48 ayrı aramanın 48'inde hem özeti hem aynı kaydı sundu. Toplu düzende bu sayı 3'tü. MCP Memory eşleşen düğümün bütün gözlemlerini döndürdü. MCPVault kısa alıntı verdiği için tam metin senaryosunda her sonuç için eşleşen satırı ayrıca okudum.

## Kapsam ve tekrar

Seçim ölçütü yerel MCP desteği ve paket indirmeleriydi. 29 Kasım–28 Aralık için npm'de [MCP Memory](https://api.npmjs.org/downloads/point/2026-11-29:2026-12-28/@modelcontextprotocol/server-memory) 933.319, [MCPVault](https://api.npmjs.org/downloads/point/2026-11-29:2026-12-28/@bitbonsai/mcpvault) 99.512 indirme gösterdi. [Basic Memory](https://pypistats.org/api/packages/basic-memory/recent) için ölçüm gününde kayan aylık sayı 61.152 idi. Bu veriler aktif kullanıcı sıralaması vermez. Obsidian kasasına MCPVault üzerinden erişildi. Masaüstü uygulaması ve bulut servisleri kapsam dışı.

Her sunucu ve düzen için ayrı geçici dizin, aynı sentetik Türkçe metinler ve aynı sorgular kullanıldı. Her proje bir tablet, Markdown dosyası veya grafik düğümü oldu. Her kısa metin tek çağrıyla yazıldı. Genel anahtar aramasında Cera'nın varsayılanı, diğerlerinde iki sonuç sınırı kullanıldı. Her anahtar yalnızca bir kayda ait. Basic Memory metin modunda sadece eşleşen satırı istedi. Doğrulama okumaları, sözcük denemeleri ve uzun metin kontrolleri ayrı tutuldu.

`o200k_base` ile araç adı, JSON argümanları ve dönen metin ayrı sayılıp toplandı. Tasarruf formülü `100 × (1 − Cera / rakip)`. Araç listesini baştan yükleyen istemciler için son sütun ayrıca eklenebilir. Fatura, toplam sohbet limiti, önbellek veya model üretimi ölçülmedi. Rastgele kimlikler, dosya yolları ve durum iletileri sayıları biraz değiştirebilir.

[Ölçüm betiği](scripts/compare-memory.mjs) için PowerShell'de depo kökünden, proje bağımlılıkları kurulu halde çalıştırın.

```powershell
$lab = Join-Path $env:TEMP ("memory-peers-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $lab | Out-Null
npm install --prefix $lab --ignore-scripts --no-audit --no-fund '@modelcontextprotocol/server-memory@2.2.4' '@bitbonsai/mcpvault@0.20.0'
py -3.14 -m venv "$lab\bm"
& "$lab\bm\Scripts\python.exe" -m pip install --only-binary=:all: basic-memory==1.1.0
npm run build
node scripts/compare-memory.mjs $lab
```

Betiğin yazdırdığı yeni geçici klasörde `results.json` ve her düzenin `calls.json` dosyası bulunur. Gerçek kullanıcı kayıtları kullanılmaz.

Yedi süreçli ölçek ve tekrarlı izleme testi için [ölçek betiğini](scripts/scale-memory.mjs) derleme sonrasında çalıştırın:

```powershell
npm run build
node scripts/scale-memory.mjs
```
