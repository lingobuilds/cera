# Cera v0.1.1 · Ham token ölçümleri

## Üç koşunun sonuçları

Windows ve Node 24.16.0 üzerinde aynı derlemeyle üç kez `node scripts/measure-memory.mjs` çalıştırıldı. Her hücrede sırasıyla ilk kontrol, on kontrol ve on kontrol artı bir kayıt için toplam MCP tokenı yer alıyor.

| Yöntem | Koşu 1 | Koşu 2 | Koşu 3 | Ortanca |
|---|---:|---:|---:|---:|
| Her seferinde harita ve tablet | 1.459 / 10.448 / 10.487 | 1.458 / 10.439 / 10.477 | 1.463 / 10.471 / 10.510 | 1.459 / 10.448 / 10.487 |
| Harita ve revizyon değişince tablet | 1.459 / 5.693 / 5.732 | 1.458 / 5.662 / 5.703 | 1.463 / 5.686 / 5.727 | 1.459 / 5.686 / 5.727 |
| Standart özet | 612 / 912 / 952 | 610 / 911 / 952 | 612 / 915 / 954 | 612 / 912 / 952 |
| Lite özet | 269 / 569 / 1.119 | 267 / 568 / 1.120 | 269 / 572 / 1.122 | 269 / 569 / 1.120 |

30 proje ve 12 görev içeren Türkçe senaryoda 4. ve 8. kontrolden önce karar güncellendi. Lite, on kontrolde tekrarlanan harita ve tablet okumasına göre **%94,6**, revizyon kontrolüne göre **%90,0** daha az token kullandı. Oranlar sütun ortancalarından hesaplandı. Özetler daha az ayrıntı taşıyor. İlk araç listesi, gerektiğinde yenilenen liste, araç adı, JSON parametreleri ve metin yanıtları `o200k_base` ile sayıldı. Modelin cevabı, hesap kotası ve fatura ölçülmedi.

## Ölçek testi

Yedi istemcili `node scripts/scale-memory.mjs` koşusunda 100, 1.000 ve 10.000 kaydın tamamı doğrulandı. 10.000 notta 9.986 kayıt arşivdeydi. Değişmeyen kaynakları izleme senaryosunda 24.878 yerine 4.763 token kullanıldı (%80,9 azalma).

[Tüm ölçek sonuçları ve hesaplama yöntemi](CERA-COMPARISON.md)
