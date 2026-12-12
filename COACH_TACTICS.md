# Chiến thuật khởi tạo theo HLV

Role và duty được gán theo vị trí, cấu trúc sơ đồ và phong cách HLV bằng `src/modules/tactics/coach-tactic-preset.ts`. Hàm này dùng 23 role engine hiện hỗ trợ; không đọc hoặc sửa chỉ số cầu thủ.

## Thời điểm áp dụng

- CLB/tuyến đội chưa có chiến thuật: `TacticsService` tạo sơ đồ, thông số toàn đội, role và duty theo HLV. Nếu chưa mở màn chiến thuật, `MatchLineupService` dùng cùng preset khi tạo chiến thuật trước trận.
- Chiến thuật đã lưu hoặc đội hình trận đã gửi: giữ role/duty hiện tại. Đổi HLV hay mở lại màn hình không tự ghi đè cấu hình đã lưu.
- Nút áp dụng chiến thuật HLV, gồm nút trong hộp chọn sơ đồ: frontend áp dụng `headCoach.preferredTactic` vào bản đang chỉnh. Role/duty được áp dụng cả khi sơ đồ không đổi. Người chơi bấm lưu để ghi lại.
- Đổi sơ đồ thủ công vẫn chuyển các role/duty tương ứng theo vị trí như trước.

## Ví dụ

| Cấu trúc/phong cách | Role và nhiệm vụ mẫu |
| --- | --- |
| 4-3-3 Tiki-Taka | Thủ môn quét/phòng thủ; trung vệ triển khai bóng/phòng thủ; DM kiến thiết lùi sâu/phòng thủ; Mezzala/tấn công; ST số 9 ảo/hỗ trợ |
| Hai ST, trực diện | Một Target Man/hỗ trợ, một Poacher/tấn công; một CM giữ nhiệm vụ phòng thủ khi không có DM |
| Ba trung vệ và hai wingback | Wingback được dâng tấn công ở phong cách tấn công phù hợp; chuyển phòng thủ khi dùng Park the Bus |
| Gegenpressing | Thủ môn quét, trung vệ triển khai bóng, tiền vệ thu hồi bóng và tiền đạo gây áp lực |

Đây là preset cấu hình, không phải cơ chế tối ưu đội hình hay đảm bảo thắng trận. Dự bị giữ `BENCH`/`SUPPORT`; người vào sân nhận nhiệm vụ của vị trí. Các snapshot và thuật toán engine cũ không đổi. Không backfill chiến thuật CLB hoặc kết quả trận cũ.

## Kiểm chứng

Sau `npm run build`, chạy `node --test test/coach-tactic-preset.test.cjs test/tactics-instructions.test.cjs test/match-lineup.test.cjs`. Bao phủ 16 sơ đồ × 10 phong cách, nhánh khởi tạo, giữ cấu hình đã lưu, vai trò bổ trợ giữa các tuyến và hai đường tạo chiến thuật. Frontend có kiểm thử áp dụng cùng sơ đồ, đổi sơ đồ qua hộp chọn và lưu đầy đủ role/duty/thông số.

Kiểm thử dùng hàm thuần và mock; không mô phỏng hoặc chỉnh dữ liệu DB người dùng.
