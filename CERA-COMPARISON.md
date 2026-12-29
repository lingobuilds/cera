# Cera v0.1.1 · Token tasarrufu ve ölçek testi

## Aynı projeyi tekrar kontrol etmenin maliyeti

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

## Yedi istemciyle değişmeyen notları izleme

Yedi MCP istemcisinin her biri kendi 12 notunu ilk kez kimlikleriyle okudu. Sonraki dokuz kontrolde aynı notlar değişmedi. [Ölçek betiği](scripts/scale-memory.mjs) ilk okumayı iki yönteme de ekledi. Tam okuma için revizyonsuz yanıtın ölçülen maliyetini dokuz kez saydı. İzleme için dokuz gerçek `since` çağrısının her birinde `=` yanıtını doğruladı.

| Doğrulanan not | Arşivde | Tam okuma (token) | İzleme (token) | Okuma tasarrufu |
|---:|---:|---:|---:|---:|
| 100/100 | 84 | 24.990 | 4.794 | %80,8 |
| 1.000/1.000 | 985 | 24.961 | 4.810 | %80,7 |
| 10.000/10.000 | 9.986 | 24.878 | 4.763 | **%80,9** |

Bu tablo yedi istemcinin toplam okuma maliyetini gösterir. Yazma çağrıları ve araç şemaları hariçtir. Betik tüm notların kimliklerini, metinlerini ve revizyonlarını kontrol etti. Ayrıca v0.1.1 için yerel otomatik testlerin tamamı geçti (**55/55**).

Ölçek testini tekrarlamak için derlemeden sonra `node scripts/scale-memory.mjs` çalıştırın.
