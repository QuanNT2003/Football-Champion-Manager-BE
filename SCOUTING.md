# Tuyển trạch

Màn hình `/scouting` có khu vực giao nhiệm vụ ở trên và danh sách báo cáo phân trang ở dưới. API yêu cầu đăng nhập và kiểm tra chủ sở hữu CLB.

- Trung tâm `DATA_ANALYTICS`, cấp 1–10: thời gian `120 - 8 × (level - 1)` giờ thực; số lượng tối đa `level + 2`; trần OVR `min(99, 63 + 4 × level)`; trần lương cầu thủ `10.000 × level²` EUR/tuần. Đây là các giá trị cân bằng ban đầu trong `src/modules/scouting/scouting.rules.ts`.
- Mỗi CLB có một nhiệm vụ đang chạy. Cần nhân sự `SCOUT` hoặc `SCOUT_DIRECTOR` với hợp đồng `ACTIVE`. Chất lượng là trung bình bốn chỉ số đánh giá năng lực, tiềm năng, kiến thức chiến thuật và mạng lưới; xác suất ưu tiên cầu thủ phù hợp tăng từ 25% đến 95%.
- Nhiệm vụ lưu cấp trung tâm, tiêu chí, xác suất và thời hạn khi bắt đầu. Nâng cấp hoặc thay đổi nhân sự sau đó không thay đổi nhiệm vụ.
- Tìm cầu thủ có sẵn trong cùng world: cả tự do, niêm yết và ngoài thị trường. Loại cầu thủ CLB đang sở hữu, kể cả đang cho CLB khác mượn. Không sinh cầu thủ mới. Số lượng có thể ít hơn trần nếu nguồn cầu thủ không đủ.
- Quốc tịch, vị trí, tên và phạm vi thị trường cùng trần tiếp cận trung tâm luôn được giữ. Tìm kiếm không đạt có thể trả cầu thủ ngoài khoảng tuổi, giá, OVR, lương mong muốn hoặc kỹ năng; báo cáo đánh dấu rõ `is_suitable=false`. Nếu một nhóm hết ứng viên, tìm trong nhóm còn lại. Không trả trùng cầu thủ trong cùng nhiệm vụ.
- HLV trưởng đội 1 đề xuất theo sơ đồ đội 1 hiện tại, hoặc sơ đồ yêu thích nếu chưa thiết lập. Mục tiêu hai cầu thủ cho mỗi suất đá chính; một cầu thủ đa năng chỉ được tính vào một vị trí. Chọn đề xuất đặt vị trí, tuổi tối đa 27 và OVR trung bình đội 1, giới hạn theo khả năng trung tâm.
- Cron mỗi phút, lúc khởi động và khi đọc màn hình sẽ chốt nhiệm vụ đến hạn trong transaction khóa dòng CLB. Báo cáo mở trong 72 giờ tính từ **thời hạn hoàn tất đã lưu**, kể cả máy chủ khởi động lại trễ. Hết hạn vẫn giữ báo cáo. Các báo cáo cũ chưa có `expires_at` không tự mở khóa.
- `GET /players/:id` dùng danh tính JWT đã xác thực để xác định CLB xem. Query `viewerClubId` cũ không cấp quyền. Tuyển trạch mở thông tin trạng thái, hợp đồng, tăng trưởng và chấn thương nhưng không cấp quyền chỉnh sửa, rao bán, gia hạn, sa thải hoặc điều chuyển. Modal đang mở sẽ tải lại và khóa thông tin khi hết hạn.

## Cập nhật database hiện có

Chạy trong `footballChampion_BE` trước khi khởi động backend mới:

```powershell
npx prisma db execute --file prisma/patches/20261210_scouting.sql --schema prisma/schema.prisma
npx prisma generate
```

Patch chạy một lần, thêm dữ liệu nhiệm vụ/báo cáo và đổi hai cột thời gian nhiệm vụ sang DATETIME UTC. Giữ dữ liệu báo cáo cũ; nhiệm vụ cũ `IN_PROGRESS` không có tiêu chí lưu được chuyển sang `LEGACY`. Bản tạo mới trong `../qkaito_football_champion_schema.sql` đã có các trường này; không chạy patch lên database vừa tạo từ bản schema mới.

## Kiểm chứng

```powershell
npm run test:scouting
```

Test hàm tính cấp, bộ lọc, gợi ý nhân sự, kết quả phù hợp/không phù hợp, hoàn tất lặp, máy chủ xử lý trễ, chủ sở hữu, hồ sơ được mở và hồ sơ hết hạn. Có test render màn hình và trạng thái trong `footballChampion_FE/test/scouting.test.cjs`, đồng bộ cho FEv2.
