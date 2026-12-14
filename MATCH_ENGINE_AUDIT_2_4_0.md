# Rà soát độ đầy đủ của engine 2.4.0 — 2026-12-13

Báo cáo lịch sử trước nâng cấp. Các mục ưu tiên 1–4 được xử lý trong
[engine 2.5.0](MATCH_ENGINE_2_5_0.md); source 2.4 được giữ tại module replay
`match-engine.v2-4.ts`. Các giới hạn ngoài đợt 2.5 vẫn là đề xuất.

Engine đã nối các nhóm yếu tố chính, nhưng chưa mô phỏng đầy đủ tương tác bóng đá.
Cần hoàn thiện cách các yếu tố tham gia tình huống, thay vì chỉ bổ sung hệ số.
Đánh giá này dựa trên source checkout hiện tại và đối chứng offline, không thay
thuật toán trận đấu hoặc kết quả game đã lưu.

Fingerprint source: `9b9eaa4f2d61f6f2553d7da4ecbc6c5e7a770c1eda642ad91cdf07daa075f3e0`.

| Nhóm | Đã có tác động thực thi | Giới hạn |
| --- | --- | --- |
| 28 chỉ số cầu thủ | Chuyền/kiểm soát, rê/tranh chấp, tạo cơ hội, sút/đánh đầu, thủ môn và hao fitness | Có sử dụng không đồng nghĩa đã mô phỏng đủ ý nghĩa của từng chỉ số; PAC là ví dụ rõ nhất |
| 6 trạng thái trong snapshot | Fitness, fatigue, condition, morale, form, sharpness | Happiness không truyền vào engine; tâm lý trong trận thay đổi ít |
| 11 chỉ số tâm lý | 10 chỉ số có đường sử dụng; greed không tăng sức mạnh trận đấu | Loyalty chủ yếu chọn đội trưởng; stress/momentum theo tình huống chưa có mô hình riêng |
| 20 chỉ số nhân sự | 17 tham gia các hệ số hoặc lựa chọn HLV/trợ lý/chuyên gia | youth_dev, judge_potential, scout_network không dùng trong trận là hợp lý; điều chỉnh chiến thuật còn đơn giản |
| Chiến thuật | 16 sơ đồ, 10 phong cách, 30 instruction, 23 profile role; mentality/tempo/passing/pressing/line/duty | Mô hình theo vùng và xác suất, chưa có chuỗi người cầm bóng/người nhận bóng/di chuyển thực |
| Vị trí/sở trường | Độ thành thạo vị trí chính/phụ, role được giao, tương thích 36 sở trường, adaptability | Phạt role là hệ số chung lên attr/skill; chưa theo từng kỹ năng/pha, chưa học role qua số trận/tập luyện |
| 12 thói quen | Đều có nhánh xử lý trong engine/policy/matcher | Một số là bật/tắt hoặc bonus cố định, chưa phụ thuộc đủ vào hoàn cảnh |
| Diễn biến/quân số | Người còn trên sân, thẻ, chấn thương, thay người, hiệp phụ/penalty | Còn lỗi đội trưởng sau thẻ đỏ; thủ môn không được chọn trong nhánh phạm lỗi |
| Sân nhà/user | Ưu thế sân nhà mặc định và bonus thuộc CLB có user | Chưa mô hình hóa khán giả, sân trung lập, thời tiết hoặc chất lượng mặt sân trong chuyên môn |

**Đường sử dụng chỉ số cầu thủ**

| Nhóm | Chỉ số | Cách tham gia hiện tại |
| --- | --- | --- |
| Thể chất | pac, acc, sta, str, agi, bal, jum | PAC chọn người rê; ACC chọn người/sức tấn công/pressing/tranh chấp; STA hao fitness; STR/AGI/BAL/JUM trong các tổ hợp kỹ năng |
| Sút/không chiến | fin, lsh, hea | FIN sút thường/penalty/chọn người; LSH chỉ khi đã chọn sút xa; HEA ở nhánh đánh đầu |
| Xử lý bóng | dri, fir, pas, cro, tec | Rê/khống chế/chuyền/tạo cơ hội biên/kỹ thuật |
| Tư duy/vận động | vis, dec, cmp, pos, otb, wor | Quyết định đường bóng, kiểm soát/chuyền, dứt điểm, phòng ngự, chọn người dứt điểm và pressing |
| Thủ môn | gk_ref, gk_han, gk_aer, gk_ooo, gk_kic | Chặn cú sút, xử lý bóng bổng, penalty và phát triển bóng |

Nguồn chính: [match-engine.ts](src/modules/matches/match-engine.v2-4.ts:215),
[player-decision-policy.ts](src/modules/matches/player-decision-policy.ts:24).

**Tâm lý và ban huấn luyện**

| Tâm lý | Tác động hiện tại |
| --- | --- |
| professionalism | Hệ số hiệu quả cá nhân |
| determination, ambition | Sức mạnh tập thể khi bị dẫn; determination còn tham gia chọn đội trưởng |
| complacency | Giảm hiệu quả tập thể khi dẫn bàn |
| leadership | Chọn đội trưởng và tác động sức mạnh của người mang băng |
| temperament | Chọn người phạm lỗi và xác suất nhận thẻ |
| pressure_handling | Chọn đội trưởng/người sút penalty, hiệu quả dứt điểm và luân lưu |
| loyalty | Điểm chọn đội trưởng; không trực tiếp tăng khả năng sút/chuyền |
| adaptability | Chuyền bóng và giảm bất lợi do role khác sở trường |
| injury_proneness | Chọn người/nguy cơ/thời gian chấn thương |
| greed | Không trực tiếp tác động trận; đây là đặc điểm kinh tế, không phải chỉ số chuyên môn |

HLV trưởng + tối đa 2 trợ lý tạo attack/defense/control/motivation/discipline/decisions.
HLV thể lực, HLV thủ môn và physio tham gia fitness/goalkeeping/injuryPrevention/
rehabilitation. Không cộng vô hạn số người. Xem
[coachingEffects](src/modules/matches/match-engine.v2-4.ts:111).

Không nên gán thêm bonus trực tiếp cho reputation, potential, greed, khả năng
scout hoặc nhãn tính cách chỉ để mọi cột DB đều ảnh hưởng tỷ số. Tuổi, chiều cao,
cân nặng và experience cũng cần tránh cộng trùng những gì đã phản ánh qua chỉ
số thể chất/kỹ thuật/tâm lý. Chân thuận là khoảng trống phù hợp để mô hình hóa
theo hướng xử lý bóng; hiện chưa có trong EnginePlayer/snapshot.

**Các điểm đã xác nhận cần hoàn thiện**

1. **PAC chưa thực hiện vai trò đối đầu tốc độ.** PAC nằm trong trọng số chọn
   người rê, không nằm trong tổ hợp phân xử rê bóng hoặc một pha bứt tốc.
   Khi tất cả cầu thủ có các kỹ năng khác bằng nhau, tăng PAC toàn đội chỉ nhân
   trọng số lựa chọn theo cùng tỷ lệ và không làm đổi người được chọn. 8 cặp
   seed PAC 10/90 cho cùng diễn biến/thống kê. Thay PAC riêng một ST làm đổi
   kết quả 16/16 seed trong đối chứng bổ sung: PAC có hiệu lực chọn người,
   chưa phải engine tốc độ. Nguồn: [chọn người/đối đầu](src/modules/matches/match-engine.v2-4.ts:455).

2. **Mất đội trưởng trên sân sau thẻ đỏ.** Nhánh `remove` không chuyển băng;
   việc chuyển đội trưởng chỉ có trong `substitute`. Seed 1 của fixture audit:
   cầu thủ 102 bị hai vàng thành đỏ ở elapsed 88, trận dài 93 phút, danh sách
   đội trưởng còn trên sân cuối trận rỗng. Đây là lỗi có thể tái hiện, không
   phải chỉ là đề xuất tăng độ chân thực.
   [remove](src/modules/matches/match-engine.v2-4.ts:289),
   [thẻ](src/modules/matches/match-engine.v2-4.ts:491).

3. **HLV chưa cân nhắc con người khi tự đổi role.** `playerAdjustment` chọn ST
   đầu tiên chưa là False Nine khi cần hóa giải M01/M04. Hai ST có khả năng
   chuyền/tầm nhìn 10 và 90: đổi thứ tự mảng sẽ đổi người được chọn. Chưa xét
   sở trường, mức phạt role mới của 2.4 hoặc giá trị kỹ năng phù hợp. Thay người
   vì mệt đã có chấm điểm vị trí/role/fitness; không nên coi hai nhánh này là
   cùng một mức hoàn thiện. [playerAdjustment](src/modules/matches/coaching-adaptation.ts:25).

4. **Một số thói quen tác động quá cứng hoặc chưa đúng người.**
   `shoots_distance` làm mọi cú sút thuộc nhánh này thành sút xa, không phải
   tăng xu hướng theo vị trí bóng: seed 42, 15/15 tình huống sút có metadata
   của đội chủ nhà thành LONG_RANGE, thay cho 14 OPEN_PLAY + 1 HEADER.
   `first_time_shots` cộng xG dù chưa biết có nhận bóng/sút một chạm phù hợp.
   Xác suất việt vị đọc `beats_offside` của **người chuyền**; người nhận chưa
   được chọn trước pha đó. Các thói quen còn lại có tác động, nhưng vẫn cần
   điều kiện thực hiện rõ ràng, không chỉ hệ số.
   [sút](src/modules/matches/match-engine.v2-4.ts:366),
   [việt vị](src/modules/matches/match-engine.v2-4.ts:472).

5. **36 sở trường chưa có 36 profile hành vi.** 13 sở trường không có profile
   riêng trong `ROLE_BEHAVIOURS`: WIDE_TARGET_FORWARD, ENGANCHE, TREQUARTISTA,
   REGISTA, ROAMING_PLAYMAKER, SEGUNDO_VOLANTE, CARRILERO, HALF_BACK,
   DEFENSIVE_WINGER, INSIDE_FORWARD, RAUMDEUTER, OVERLAPPING_CB,
   INVERTED_FULLBACK. Khi role STANDARD và chỉ có một trong các sở trường
   này, `playerRole` trả profile trung tính. Chúng vẫn được mô hình tương thích
   role 2.4 nhận diện; một số còn khớp bonus regex. Vì vậy không kết luận chúng
   hoàn toàn vô hiệu. [playerRole](src/modules/matches/tactic-normalizer.ts:93).

6. **Chuỗi bóng, bóng chết và đối đầu còn thiếu.** Người chuyền, người rê và
   người sút được rút từ tập cầu thủ, chưa có người nhận/đối thủ theo vị trí
   bóng. Phạt góc được đếm và phát event, chưa có pha đá phạt góc gắn với event.
   Tình huống sau phạm lỗi dùng `shot(..., true)`; chưa tách sút phạt trực tiếp
   và quả treo bóng. Phạm lỗi chọn outfield nên GK không có pha phạm lỗi/thẻ
   qua nhánh này. Những điểm này giới hạn khả năng thể hiện PAC, OTB, POS,
   VIS, chỉ số không chiến và role phối hợp.
   [possession](src/modules/matches/match-engine.v2-4.ts:412),
   [foul](src/modules/matches/match-engine.v2-4.ts:485).

7. **Tâm lý và mức hòa nhập chưa đủ ngữ cảnh.** Có phản ứng khi dẫn/bị dẫn,
   ảnh hưởng đội trưởng, team talk giữa hiệp và cập nhật morale/form sau trận.
   Chưa có trạng thái stress theo phút/tỷ số/tầm quan trọng trận, phản ứng tâm
   lý cá nhân sau sai lầm/bàn thua, độ ăn ý cặp cầu thủ hoặc tiến trình học role.
   `pressure_handling` đang tác động theo một công thức dứt điểm chung, chưa
   mô hình hóa rõ khác biệt một cơ hội thường và cơ hội quyết định cuối trận.

Các giới hạn khác: vị trí x/y chủ yếu là vị trí tham chiếu, chưa di chuyển theo
bóng; số lượt possession cố định 3 mỗi tick; tempo tác động sức mạnh/rủi ro/
fitness chứ chưa trực tiếp thay đổi tần suất xử lý. Chặn cú sút đang cộng vào
tackles/tacklesWon; cần xem lại ngữ nghĩa thống kê khi tách mô hình tình huống.

**Thứ tự nâng cấp đề xuất — chưa phải yêu cầu triển khai đã chốt**

| Đợt | Phạm vi | Kết quả cần nghiệm thu |
| --- | --- | --- |
| 2.5, ưu tiên cao | Đội trưởng sau khi rời sân; PAC/ACC trong pha chạy/đuổi; chọn người đổi role theo kỹ năng và sở trường; ngữ cảnh thói quen/đúng người nhận | Tái hiện được từng lỗi cũ và kiểm tra hành vi sửa, giữ replay lịch sử |
| Đợt tiếp | Người cầm bóng/người nhận/đối thủ, chuỗi pha theo vùng; hoàn thiện 13 profile; bóng chết/không chiến và chân thuận | Vai trò phối hợp và ưu thế kỹ năng tạo ra pha bóng đúng nguyên nhân; không cần triển khai 2D toàn diện ngay |
| Sau đó | Stress/động lực theo tình huống, ăn ý/học role, chất lượng quyết định HLV và sân thi đấu | Hiệu ứng có trần, không cộng trùng chỉ số/nhãn, có kiểm chứng nhiều seed |
| Xuyên suốt | Sensitivity từng chỉ số, kiểm thử tương tác và phân bố thống kê, replay/transaction MySQL kiểm thử | Có tác động đúng hướng và đúng hoàn cảnh; vượt test hash hoặc tỷ lệ thắng khắc chế không đủ để chứng minh chân thực |

Mọi đợt sửa thuật toán phải có version/mô hình mới và giữ nhánh replay cũ.
Nếu cần sửa cấu trúc DB cho học role/ăn ý, dùng schema SQL nguồn của dự án.

**Bằng chứng và cách chạy lại**

- [Audit cơ bản](test/fixtures/match-engine-audit-2.4.0.json): 448 lần mô phỏng
  tương ứng 28 chỉ số × 8 seed × 2 mức 10/90, giữ các yếu tố còn lại; thêm các
  probe nhỏ về role, HLV, thói quen, đội trưởng và trường chưa truyền vào snapshot.
- [Audit điều kiện](test/fixtures/match-engine-audit-2.4.0-conditional.json): 128
  lần mô phỏng tương ứng 4 ngữ cảnh × 16 seed × 2 mức. LSH khi bật sút xa đổi
  kết quả 16/16 seed; GK_HAN và GK_AER khi đối thủ chơi biên đổi 3/16 seed mỗi
  chỉ số; PAC riêng một ST đổi 16/16 seed. Do đó không gọi các chỉ số không
  đổi kết quả trong mẫu cơ bản là hoàn toàn không được sử dụng.
- Tái hiện bằng `node scripts/audit-match-engine.cjs --previous --samples=8`; thêm
  `--focus=conditional --samples=16` cho đối chứng điều kiện. Công cụ nạp TS
  source trực tiếp, không dùng dist làm bằng chứng hiện trạng, không import
  Prisma/service hoặc gọi endpoint mô phỏng.
- Đây là thử nghiệm độ nhạy và ca tái hiện giới hạn; chưa chứng minh thứ tự
  mạnh/yếu hoặc độ cân bằng của từng chỉ số. Mốc trước đã đạt 155 ca engine và
  11.520 trận báo cáo khắc chế; lần audit này không chạy lại toàn bộ bộ đó.
  Source fingerprint vẫn khớp. Chưa kiểm thử MySQL thật.
