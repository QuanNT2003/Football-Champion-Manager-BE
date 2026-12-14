# Vị trí và role trong engine 2.4.0

Đây là mốc triển khai mô hình phù hợp cầu thủ. Từ đợt [2.5.0](MATCH_ENGINE_2_5_0.md),
trận mới thêm executionModel contextual_actions_v1; các công thức phù hợp
vị trí/role dưới đây vẫn được dùng. Snapshot 2.4 chuyển về nhánh replay cố định.

Trận mới qua `MatchSimulatorService` dùng `contextual_v2`, rulebook `2.0.0` và
`config.playerFitModel = position_role_v1`. Mô hình phù hợp cầu thủ có version
riêng với mô hình khắc chế chiến thuật. Không đổi cấu trúc DB.

## Vị trí

Snapshot riêng tư lưu `positionAbilities`: độ thành thạo của toàn bộ vị trí cầu thủ
đã có trong `player_positions`, gồm cả vị trí phụ. Đá chính và vào sân thay người
đều tra vị trí thực tế được giao trong bảng này. Giá trị 0 vẫn là giá trị hợp lệ.

Khi không có vị trí đích, lấy 65 nếu có vị trí cùng nhóm GK/DEF/MID/FWD, hoặc 35
nếu khác nhóm. Giữ công thức hiệu quả vị trí hiện có:

`positionFactor = 0.72 + 0.28 × ability / 100`

HLV chọn người thay theo OVR, độ thành thạo vị trí đích, độ phù hợp role được kế
thừa và thể lực hiện tại. Cầu thủ vào sân kế thừa role/duty/instruction của slot;
sở trường chính/phụ của cầu thủ giữ nguyên. Thủ môn bất đắc dĩ vẫn dùng ability 25.

## Role được giao và sở trường

`player-suitability.ts` phân nhóm trách nhiệm cho đủ 36 sở trường trong danh mục,
bao gồm các sở trường chưa có role tương ứng trong bộ chọn 23 role hiện tại.
Độ quen role lấy mức tốt nhất từ sở trường chính và phụ:

| Quan hệ với role được giao | Độ quen | Giảm hiệu quả trước thích nghi |
| --- | ---: | ---: |
| Trùng sở trường chính | 100 | 0% |
| Trùng sở trường phụ | 90 | 2% |
| Cùng nhóm trách nhiệm với sở trường chính | 75 | 5% |
| Cùng nhóm trách nhiệm với sở trường phụ | 65 | 7% |
| Khác nhóm sở trường đã biết | 40 | 12% |

Role STANDARD, role chưa biết hoặc không có dữ liệu sở trường hợp lệ dùng mức
trung tính. Không tự gán một sở trường giả khi thiếu dữ liệu.

`roleFactor = 1 - (1 - familiarity / 100) × 0.20 × (1 - adaptability / 100 × 0.25)`

Adaptability chỉ giảm tối đa 25% phần bất lợi, không cộng thưởng khi đã đúng role.
Ví dụ Poacher được giao False Nine, không có sở trường phụ phù hợp: hiệu quả role
còn 88% khi adaptability 0, 89.5% khi 50, 91% khi 100. Đây là tham số cân bằng
game, không phải dữ liệu đo bóng đá thực tế hoặc yêu cầu tỷ lệ do người dùng chốt.

Hiệu quả chỉ số trong các pha xử lý nhân cả hệ số vị trí và role đúng một lần.
Không trừ trực tiếp OVR/chỉ số DB. Chỉ số kỹ thuật, tâm lý, thể lực và ban huấn
luyện vẫn tham gia như trước. Role được giao tiếp tục quyết định hành vi; sở
trường không còn tự cộng bonus chuyên môn của một role trái nhiệm vụ trong mô
hình mới. Chưa có tích lũy độ quen role qua tập luyện hay số trận.

## Replay và phạm vi

Snapshot không có `playerFitModel` giữ đường tính cũ và version 2.3.0/2.2.0/2.1.0.
Mô hình mới chỉ chấp nhận cùng contextual_v2; mã mô hình lạ bị từ chối.
Không mô phỏng lại trận đã chốt. Seed, cấu hình và toàn bộ độ thành thạo chỉ lưu
trong snapshot riêng tư, không thêm dữ liệu ẩn vào API công khai.

`test/player-suitability.test.cjs` kiểm tra đủ catalog, mức quen role, khả năng
thích nghi, thay người/vị trí phụ, hành vi qua nhiều seed, replay và luồng service
bằng mock. Mười hash contextual_v2 được chụp từ source build trước nâng cấp.
`test/match-engine-fit.test.cjs` áp dụng bộ bất biến engine hiện có lên 2.4.0.

Chạy `npm run test:engine`. Công cụ hiệu chỉnh offline hỗ trợ
`--player-fit=position_role_v1`; không gọi service/Prisma và không ghi dữ liệu game.

## Kiểm chứng ngày 2026-12-13

- Backend build đạt. Bộ kiểm thử engine đạt tổng 155/155 ca: 152 ca chạy trong
  lúc tái tạo report; 3 ca kiểm tra report chạy sau khi mô phỏng offline hoàn tất.
- 19 hash replay giữ nguyên: 4 legacy 2.1.0, 5 contextual_v1 2.2.0 và 10
  contextual_v2 2.3.0 (gồm cấu hình cardRate cũ và 2/3).
- Đối chứng role: 64 cặp trận cùng seed, cùng chỉ số/vị trí/role được giao;
  tổng chênh lệch xG của phía được xét giảm từ -8.18 khi đúng sở trường xuống
  -55.03 khi lệch sở trường. Đổi luân phiên sân, không chấn thương ngẫu nhiên.
- Hiệu chỉnh 2.4.0: 2.048 trận bảng tham khảo, thắng 69.19%; từng cặp 60.94%
  trở lên. Toàn bộ 76 cặp có khắc chế: 2.432 trận, thắng 69.49%. Hai report
  `test/fixtures/tactical-fit-*-validation.json` dùng seed độc lập 12000/13000.
  Mẫu ngang chỉ số/HLV, không ưu thế user/sân nhà, role STANDARD trung tính;
  đây không phải xác suất cố định cho đội có thể lực/sở trường/chất lượng khác.
- Tái chạy 7 report khắc chế 2.3.0, tổng 7.040 trận: kết quả cân bằng giữ nguyên,
  source hash cập nhật từ lần chạy thực. Tổng hai nhóm report là 11.520 trận;
  source/ruleset/guide fingerprint được đối chiếu, không sửa số liệu để qua test.
- Chỉ kiểm tra hàm thuần/mock/offline. Chưa thử trên MySQL thật hoặc triển khai
  backend đang chạy; không gọi mô phỏng trên dữ liệu game thật.
