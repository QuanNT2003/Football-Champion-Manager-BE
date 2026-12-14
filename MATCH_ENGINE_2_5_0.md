# Engine 2.5.0 — xử lý tình huống, tốc độ, đội trưởng và HLV

Phạm vi người dùng yêu cầu triển khai sau audit 2.4: sửa đội trưởng khi rời sân,
đưa PAC/ACC vào đối đầu, lựa chọn người tự đổi role theo khả năng/sở trường,
và ngữ cảnh thói quen sút/việt vị. Không đổi cấu trúc DB.

Trận mới qua `MatchSimulatorService` dùng contextual_v2/rulebook 2.0.0,
`playerFitModel = position_role_v1` và **`executionModel = contextual_actions_v1`**.
Các hệ số mới là tham số cân bằng game, không phải xác suất bóng đá thực tế.

**Đội trưởng**

- Khởi tạo đúng một đội trưởng trong XI, giữ lựa chọn đã lưu nếu hợp lệ.
- Cầu thủ rời sân do thẻ đỏ/hai vàng, thay người hoặc chấn thương không được
  thay thế đều bàn giao băng cho người còn trên sân.
- Khi thay người, chọn đội trưởng sau khi người mới đã vào sân; dự bị chưa vào
  sân không thể được chọn. Giữ người đang mang băng nếu người đó vẫn thi đấu.
- Dùng điểm leadership/determination/loyalty/pressure_handling hiện có; hòa
  điểm phân xử theo ID ổn định, không theo thứ tự query.
- Cờ đội trưởng cuối trận được lưu theo luồng kết quả hiện có. Snapshot input
  giữ đội trưởng đầu trận để replay; không thêm loại event chưa có bản dịch.

**Đường bóng và PAC/ACC**

- Chọn người nhận trước khi kiểm tra hoàn tất/việt vị, dựa trên vùng đường bóng,
  kỹ năng và hành vi role, gồm xu hướng dứt điểm/chạy/không chiến hiện có.
- PASS_COMPLETED ghi người nhận ở relatedPlayerId. Người nhận tiếp tục là
  người rê hoặc sút trong lượt đó, thay cho chọn cầu thủ độc lập ở từng bước.
- Tranh chấp rê dùng DRI/AGI/BAL đối đầu TAC/STR/AGI; phần chạy/đuổi dùng
  hiệu quả PAC/ACC của hai người, đã chịu trạng thái/vị trí/role như các skill.
- Chênh lệch tốc độ chia 500, giới hạn ±0.08 ở trung lộ, ±0.10 ở biên,
  ±0.14 khi khai thác khoảng trống. Khi không có pha rê, đường bóng SPACE có
  thể dùng lợi thế chạy để điều chỉnh cơ hội. Không cộng lại cùng lợi thế
  chạy vào cơ hội sau khi đã phân xử pha rê trong lượt đó.
- Không thêm PAC vào sức mạnh chung hoặc OVR. Giữ số possession/tick hiện có.

**Việt vị và thói quen dứt điểm**

- Việt vị đọc `beats_offside` của người nhận, xét hướng đưa bóng/vùng nhận,
  defensive line và bẫy việt vị. Thói quen của người chuyền không thay thế
  khả năng chạy chỗ của người nhận. Đường chuyền lùi hợp lệ không bị kiểm
  việt vị; nhánh SPACE dùng độ sâu nhận dự kiến để phản ánh bước chạy.
- `shoots_distance` và SHOOT_ON_SIGHT tăng xu hướng sút xa, không ép 100%
  cú sút. Lựa chọn còn phụ thuộc vùng BOX/EDGE/DISTANCE, tương quan LSH/FIN
  và WORK_BALL_INTO_BOX. Cầu thủ không có thói quen vẫn có thể sút xa.
- `first_time_shots` chỉ tăng xu hướng sút một chạm khi có đường bóng nhanh
  tới vùng gần khung thành và chưa rê bóng; không cộng bonus tự động cho mọi
  cú sút. Khi thực hiện, FIR tham gia cùng FIN/CMP/TEC; bonus xG 0.01 chỉ
  áp dụng đúng pha, metadata firstTime giúp kiểm chứng.
- Tạt sớm từ biên hoặc đường bóng WIDE có thể tạo đánh đầu. Chỉ dẫn
  HIT_EARLY_CROSSES vẫn có hiệu lực; sau khi rê không còn coi là nhận quả
  tạt để đánh đầu. `places_shots` chỉ tăng độ chính xác ở kiểu sút đặt lòng
  phù hợp, không tăng cho đánh đầu/sút xa/một chạm.

Các vùng/độ sâu nhận vẫn là xấp xỉ từ sơ đồ và route, chưa phải tọa độ bóng/
chuyển động 2D. Bóng chết vẫn dùng nhánh đơn giản; chưa triển khai hệ thống
thực hiện phạt góc, sút phạt trực tiếp hoặc chọn chân thuận riêng.

**HLV tự giao lại nhiệm vụ**

- Hóa giải M01/M04: chấm điểm các ST có thể chuyển sang False Nine theo
  PAS/VIS/FIR/DEC/CMP, độ thành thạo vị trí, tương thích role và fitness
  thực tại thời điểm quyết định; không chọn ST đầu tiên theo thứ tự mảng.
- Không giao nhiệm vụ nếu điểm phù hợp dưới ngưỡng cân bằng 45. Cầu thủ có
  sở trường phù hợp được lợi từ hệ số role hiện có; không sửa sở trường gốc.
- Điều chỉnh người giữ tuyến hoặc làm điểm nhận phản công cũng chọn theo
  kỹ năng phù hợp/thể lực và phân xử ID ổn định.
- Giữ quyết định dựa trên diễn biến đã xảy ra, chất lượng staff, khung phút
  và tối đa ba lần điều chỉnh; không đọc trước kết quả hoặc chỉ số đối thủ
  để gian lận quyết định.

**Replay và fingerprint**

- `match-engine.v2-4.ts` là bản byte nguyên vẹn trước nâng cấp. Snapshot
  không có executionModel được chuyển về module này, giữ 2.4/2.3/2.2/2.1.
- Mã execution không hỗ trợ, hoặc kết hợp thiếu playerFitModel/contextual_v2,
  bị từ chối rõ ràng. Không tự diễn giải snapshot cũ thành trận mới.
- Các dependency dùng chung của nhánh replay chưa bị sửa. Lần nâng cấp sau
  sửa normalizer, role profile hoặc rulebook phải giữ dependency lịch sử
  tương ứng; chỉ sao chép thân engine không đủ bảo đảm replay nếu sửa chúng.
- Fingerprint mặc định của công cụ là nhánh lịch sử: danh tính module gốc
  `match-engine.ts` nay đọc chính nội dung frozen `match-engine.v2-4.ts`.
  Vì code thực thi cũ không đổi, 9 report 2.3/2.4 giữ nguyên hash hợp lệ.
  Fingerprint `contextual_actions_v1` bao gồm dispatcher/engine mới, policy
  tình huống, module replay và các dependency, được dùng cho report 2.5.
- 8 hash toàn bộ output 2.4 được chụp trước khi sửa, bổ sung các hash 2.1,
  2.2 và 2.3 đã có. Snapshot vẫn riêng tư; API không đưa executionModel,
  chỉ số ẩn, seed hoặc công thức cân bằng ra frontend.

**Kiểm chứng**

`npm run test:engine` bao gồm bộ bất biến hiện có cho 2.5, replay lịch sử,
đội trưởng ở mọi đường rời sân, lựa chọn HLV độc lập thứ tự mảng, ngữ cảnh
sút/việt vị, liên kết người nhận với người rê/sút, độ nhạy PAC và 30 instruction.

Hiệu chỉnh offline dùng `scripts/calibrate-tactical-dominance.cjs` với
`--player-fit=position_role_v1 --execution=contextual_actions_v1`; report có
fingerprint riêng. `scripts/audit-match-engine.cjs` mặc định rà mô hình mới;
thêm `--previous` để tái hiện audit 2.4.

Không mô phỏng lại trận đã chốt hoặc gọi mô phỏng trên DB game thật. Độ ăn ý,
học role, 13 profile sở trường còn thiếu và tâm lý động theo tình huống là
các mốc sau audit, chưa nằm trong lần triển khai này.

**Kết quả kiểm chứng ngày 2026-12-13**

- Backend build đạt. Tổng **185/185 ca đạt**: 184 ca runtime/replay/mock/catalog
  chạy cùng bộ engine; 1 ca xác nhận toàn bộ report chạy sau khi hiệu chỉnh.
- **27 hash output replay** giữ nguyên: 4 của 2.1, 5 của 2.2, 10 của 2.3 và
  8 của 2.4 chụp trước khi sửa. 30 instruction vẫn tác động tới hành vi.
- Đối chứng PAC qua 64 cặp seed, cùng các chỉ số khác và đổi luân phiên sân:
  PAC10 rê thành công 506/1093 (46.29%); PAC90 đạt 592/1081 (54.76%).
  Kiểm tra thuần còn xác nhận mức lợi thế bị giới hạn, ngang tốc độ trung tính
  và vai trò của khoảng trống. Không dùng kết quả này làm cam kết tỷ lệ thắng.
- Audit điều kiện bổ sung 512 mô phỏng, 64 seed cho mỗi cặp so sánh: LSH đổi
  kết quả 64/64 khi bật sút xa; GK_HAN/GK_AER đổi 6/64 mỗi chỉ số khi đối thủ
  chơi biên; PAC riêng ST đổi 20/64. Mẫu 16 seed ban đầu chưa ghi nhận thay đổi
  đầu ra cho hai chỉ số thủ môn; không suy điều đó thành chỉ số không được dùng.
- Probe người tạo cơ hội chọn cùng ST phù hợp khi đảo thứ tự danh sách.
  Probe đội trưởng seed2: cầu thủ102 bị đuổi elapsed61, cầu thủ101 mang băng
  trên sân cuối trận93 phút. Kiểm thử còn bao phủ thay người và chấn thương
  không có người thay. Bật shoots_distance ở mẫu seed42 tạo hỗn hợp sút xa,
  sút thường và đánh đầu, thay cho ép toàn bộ thành sút xa.

| Report 2.5 | Trận | Tỷ lệ thắng của phía có khắc chế |
| --- | ---: | ---: |
| Bảng tham khảo, seed19000 | 2.048 | 73.10%; từng cặp tối thiểu63.28% |
| Toàn bộ76 cặp có rule, seed20000 | 2.432 | 65.50% |
| Baseline đối chứng, seed21000 | 512 | 73.44% |
| Đối thủ hóa giải, cùng seed21000 | 512 | 54.49% |
| Đối thủ chỉ số85 so60 | 512 | 6.45% |
| Phía có khắc chế fitness0 | 512 | 24.80% |
| Phía có khắc chế staff20 | 512 | 64.45% |

Tổng 7 report mới là **7.040 trận**. Các report
`test/fixtures/tactical-actions-*-validation.json` cùng source/ruleset/guide
fingerprint phù hợp. Source model2.5:
`0413519af4d3f355631212ccb48d85e9b63a5dad14ac70ba0eabce84679c84dc`.
9 report lịch sử, 11.520 trận ở các mốc trước vẫn gắn code replay chính xác.

Mẫu chuẩn dùng cùng chỉ số/HLV60, roleSTANDARD trung tính, không bonus user/
sân nhà/chấn thương ngẫu nhiên. Các tỷ lệ trên không đại diện cố định cho
đội thật hoặc mọi cấu hình cầu thủ. Chỉ pure/mock/offline, chưa chạy MySQL
kiểm thử hoặc chủ động triển khai/khởi động lại backend đang chạy.
