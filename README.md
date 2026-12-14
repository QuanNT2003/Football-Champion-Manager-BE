# ⚽ QKaito Football Champion Manager - Backend API

> Hệ thống máy chủ Backend hoàn chỉnh cho game quản lý bóng đá chuyên sâu **Football Champion Manager**, được xây dựng bằng **NestJS + TypeScript + Prisma ORM** kết nối cơ sở dữ liệu MySQL 8.0 (91 bảng dữ liệu, 17.630 CLB và hơn 282.000 cầu thủ).

---

## Danh mục phong cách thi đấu

`play_styles` lưu 36 loại với `id` (INT UNSIGNED, khóa chính), `code`
(unique), `name`, `name_vi`, `position_codes` (mảng JSON các mã từ `positions.code`).
ID chuẩn được khai báo rõ trong master seed; ví dụ 10 = TRADITIONAL_WINGER,
35 = SHOT_STOPPER. Không suy ID từ thứ tự mảng trả về hoặc từ vị trí cầu thủ.

`player_tactics.primary_style_id` (bắt buộc, không có default) và
`secondary_style_id` (nullable) là khóa ngoại tới `play_styles.id`.
Vị trí sở trường lấy từ `player_positions`, ưu tiên `is_preferred`, rồi ability
cao nhất, rồi position_id nhỏ nhất. Cả hai phong cách phải phù hợp vị trí này;
phong cách phụ không được trùng phong cách chính.

GET `/players/play-styles?positionId=1` trả danh mục phù hợp ID vị trí, bỏ query
để lấy đủ danh mục. API hồ sơ trả hai ID trong `tactics` và các bản ghi danh mục
trong `play_styles`; cả hai frontend tra theo ID và dùng tên từ DB. Engine đổi
ID sang mã hành vi tại bước tạo input từ relation đã tải sẵn, không truy vấn
trong từng tick; snapshot/replay cũ và mã vai trò chiến thuật của đội hình giữ
hợp đồng riêng. Danh mục 36 loại không đồng nghĩa engine có 36 hành vi riêng.

Schema nguồn: `../qkaito_football_champion_schema.sql`; dữ liệu danh mục:
`../qkaito_football_champion_seed_data.sql`. Hai file world/full dump dùng ID.
Học viện sinh hồ sơ version 2 theo danh mục; ký hợp đồng dùng `playerTacticsForCreate`
để kiểm tra ID số, vị trí và cờ thói quen 0/1. Chỉ hai ID và 12 cờ được ghi vào DB;
hồ sơ có mã text cũ, chuỗi số hoặc phong cách phụ trùng/sai vị trí bị từ chối.

Công cụ bảo trì chạy thủ công (không chạy lúc khởi động backend):

```powershell
npm run prisma:generate
npm run build
node scripts/normalize-player-play-styles.cjs
node scripts/normalize-player-play-styles.cjs --apply
node scripts/normalize-player-play-styles.cjs --database
node scripts/normalize-player-play-styles.cjs --database --apply
```

Lệnh không có `--apply` chỉ kiểm tra. Lệnh SQL đọc/ghi theo dòng, thay file sau
khi xác nhận đủ dữ liệu. Lệnh database sao lưu tactics, danh mục và hồ sơ học viện
vào `.local-backups/*.jsonl.gz` trước khi chuyển đổi; lấy định nghĩa bảng từ schema
nguồn, không import lại toàn bộ schema. Chạy khi backend dừng để tránh phát sinh
cầu thủ trong lúc bảo trì. DDL MySQL tự commit, cần giữ bản sao lưu nếu phải khôi phục.
Mã cũ hợp lệ được giữ; mã chính sai được thay bằng phong cách mặc định đúng vị trí;
mã phụ sai/trùng được xóa. Phong cách và thói quen là hai phần riêng, giữ nguyên
12 cờ thói quen. Công cụ có thể chạy lại, không tự sửa kết quả trận đã chốt.

Kiểm thử: `npm run test:play-styles`. `npm run test:academy:db` tạo và ký cầu thủ
cho đủ 18 vị trí trên MySQL trong transaction, rồi kiểm tra rollback toàn bộ fixture.

## Đăng ký và đăng nhập bằng Google (v1 và v2)

Đã tích hợp Google Identity Services, xác minh ID token tại backend, tự tạo tài khoản
và liên kết email đã có tài khoản sau khi xác minh mật khẩu game. Tài khoản Google
mới không cần mật khẩu riêng; ứng dụng không nhận mật khẩu Google. Cần cấu hình
`GOOGLE_CLIENT_ID` để bật nút đăng nhập. Xem [hướng dẫn cấu hình](GOOGLE_AUTH_SETUP.md).

## 🚀 Công Nghệ Sử Dụng

- **Framework**: [NestJS](https://nestjs.com/) v10 (TypeScript)
- **Database & ORM**: [Prisma ORM](https://www.prisma.io/) v5 kết nối MySQL 8.0 / MariaDB 10.5
- **Bảo Mật & Xác Thực**: JWT Authentication + Passport JWT + Bcrypt
- **Tài Liệu API**: Swagger / OpenAPI 3.0 tự động sinh tại `/api/docs`
- **Realtime**: WebSockets ([Socket.IO](https://socket.io/)) cho luồng mô phỏng trận đấu trực tiếp (Live Match Simulation)
- **Lập Lịch**: `@nestjs/schedule` phục vụ vòng lặp ngày mùa giải (Season Day Cycle)

---

## Học viện bóng đá trẻ

Màn hình `/academy` có trong cả `footballChampion_FE` và `footballChampion_FEv2`, truy cập từ menu **Học viện trẻ**.

- Hiển thị đội trẻ U19/U21. Nút **Chiêu mộ** chỉ bật khi kỳ chuyển nhượng mở; API kiểm tra lại quyền quản lý CLB và cả hai cờ chuyển nhượng của mùa/timeline.
- Khi khởi tạo mùa, chốt cấp học viện và chỉ tiêu cho tất cả CLB, kể cả CLB chưa có người quản lý. Server khởi động cũng bổ sung các lứa còn thiếu.
- Chỉ tiêu `5 + floor(level / 2)`: cấp 1 có 5; 2–3 có 6; 4–5 có 7; 6–7 có 8; 8–9 có 9; cấp 10 có 10.
- Tuổi 14–16. Xác suất PA từ 80 của mỗi ứng viên là `level × 3%`, tối đa 30%. Đây là xác suất độc lập, không phải số tài năng bảo đảm trong một lứa.
- OVR từ `20 + 2 × level` đến `34 + 2 × level`, cộng 2 điểm mỗi tuổi trên 14 và không vượt PA. PA thường từ `45 + 2 × level` đến 79; nhóm tài năng cao có PA 80–99.
- Lần đầu mở tuyển sinh sinh và lưu toàn bộ hồ sơ theo cấp đã chốt. Mở lại hoặc sang kỳ chuyển nhượng giữa mùa không sinh lại. Ký một người giảm một ứng viên; `player_count` giữ số ban đầu.
- Ký miễn phí, hợp đồng 3 mùa tính cả mùa ký, lương tuần `max(100, OVR × 10)`. Tạo đủ cầu thủ U21, vị trí, attributes, mentality, tactics, trạng thái, hợp đồng, thống kê và tin CLB trong cùng transaction.
- Hợp đồng học viện dùng `squad_role = ACADEMY` và lưu số thứ tự mùa trong các cột hợp đồng `*_season_id`; xử lý hết hạn/gia hạn không phụ thuộc ID database liên tiếp.
- Nâng cấp học viện áp dụng cho lứa mùa sau. Chuyển mùa đánh dấu ứng viên chưa ký là EXPIRED, giữ cầu thủ đã ký và các lứa lịch sử.

API yêu cầu JWT và người đang quản lý CLB:

| Method | Endpoint | Chức năng |
| --- | --- | --- |
| GET | `/clubs/:clubId/academy` | Đội trẻ, cấp học viện, chỉ tiêu và trạng thái tuyển sinh |
| POST | `/clubs/:clubId/academy/recruitment` | Mở lại danh sách ứng viên của mùa |
| POST | `/clubs/:clubId/academy/candidates/:candidateId/sign` | Ký ứng viên vào U21 |

Cấu trúc và dữ liệu database được quản lý tập trung trong ba file SQL gốc, import theo thứ tự:

1. `../qkaito_football_champion_schema.sql`: bảng, cột, index và khóa ngoại.
2. `../qkaito_football_champion_seed_data.sql`: dữ liệu danh mục và cấu hình.
3. `../qkaito_football_champion_world1_season1_data.sql`: dữ liệu thế giới 1, mùa 1.

Mọi thay đổi database phải cập nhật trực tiếp các file gốc tương ứng và đồng bộ `prisma/schema.prisma` khi thay đổi cấu trúc. Không tạo file SQL cập nhật cấu trúc hoặc migration riêng. Người dùng tự import lại database.
Backend không tự sửa cấu trúc database khi khởi động.
Các lứa cũ thiếu snapshot được giữ nguyên, không tự tạo lại ứng viên.

`npm run test:academy` build và kiểm thử nghiệp vụ. `npm run test:academy:db` kiểm thử MySQL bằng thế giới/CLB riêng rồi rollback toàn bộ dữ liệu kiểm thử; cần database có cấu trúc khớp schema chính và có dữ liệu người dùng, CLB, tiền tệ SOFT hoạt động, học viện cấp 10.

## Nhà tài trợ

Màn hình tài chính của FE và FEv2 có nút **Nhà tài trợ** mở modal lời mời và hợp đồng có hiệu lực. API yêu cầu JWT và chủ quản lý CLB:

- `GET /finances/club/:clubId/sponsorships`: xem hợp đồng và suất còn lại.
- `POST /finances/club/:clubId/sponsorships/offers`: sinh lời mời lần đầu rồi dùng lại danh sách đã lưu trong mùa.
- `POST /finances/club/:clubId/sponsorships/:offerId/sign`: ký và nhận toàn bộ CASH trong cùng transaction với hợp đồng và sổ giao dịch.

Mỗi mùa ký tối đa 4 hợp đồng, đồng thời không quá 4 hợp đồng có hiệu lực. Không có hủy/đổi nhà tài trợ giữa mùa. Hết mùa, cả hợp đồng và lời mời cũ chuyển `EXPIRED`; mùa mới có 4 suất mới. Khóa CLB rồi khóa mùa ngăn ký trùng hoặc vượt giới hạn khi gửi nhiều yêu cầu đồng thời. `idempotency_key = SPONSORSHIP_<id>` bảo vệ sổ giao dịch.

Phòng tài chính dùng cơ sở hiện có `COMMERCIAL_OFFICE` (Văn phòng thương mại). Cấp hiện tại vẫn áp dụng trong lúc nâng cấp; thiếu công trình tính cấp 0. Lần mở đầu mùa sinh `4 + floor(level × 4 / 10)` lời mời, tối đa 8, lấy từ danh mục `sponsors` và không lặp thương hiệu. Danh tiếng CLB chuẩn hóa 0–10.000 và cấp phòng 0–10 tạo sức hút `0,65 × reputation / 10000 + 0,35 × level / 10`. Sức hút tăng cơ hội thương hiệu danh tiếng và khoản tài trợ cao. Mức tiền nguyên 1–100M dùng phân phối `1 + floor(100 × U^(10 − 7 × sức hút))`, chặn trên 100M; xác suất giảm theo giá trị, kể cả ở cấp cao nhất. Lời mời đã sinh không đổi khi tải lại hoặc nâng cấp trong mùa; không phát sinh dòng thu tiền cho lời mời chưa ký.

Schema chuẩn `../qkaito_football_champion_schema.sql` và Prisma đã bổ sung `club_sponsorships.season_id` cùng index/khóa ngoại. Danh mục nhà tài trợ tiếp tục lấy từ `../qkaito_football_champion_seed_data.sql`; không cần thêm hợp đồng mẫu vào `../qkaito_football_champion_world1_season1_data.sql` vì lời mời được sinh khi CLB mở danh sách lần đầu trong mùa. Người dùng tự import lại ba file SQL gốc theo thứ tự nêu trên, sau đó tạo Prisma Client và khởi động lại backend:

```sh
npm run prisma:generate
```

Backend không tự sửa schema. Hợp đồng `ACTIVE` từ dữ liệu cũ chưa có mùa được gắn vào mùa hiện tại nếu chưa hết hạn và vẫn chiếm suất. `npm run test:sponsorships` kiểm thử xác suất, lưu lời mời, quyền quản lý, ký đồng thời, giới hạn, rollback và chuyển mùa với database giả lập.

## Nâng cấp cơ sở vật chất

- `POST /clubs/:id/facilities/:facilityId/upgrade` kiểm tra quyền quản lý, trừ CASH theo `facility_levels.cost` của cấp tiếp theo và tạo công trình `IN_PROGRESS` trong cùng transaction. Mỗi CLB chỉ có một công trình đang thi công; khóa hàng CLB và mùa giải ngăn hai yêu cầu đồng thời thu phí hai lần.
- Mọi công trình mất cố định **48 giờ thực tính từ `started_at`**, không phụ thuộc chuyển ngày game hoặc chuyển mùa. Ví dụ khởi công 23:00 ngày 23/11: đến 00:00 ngày 24/11 vẫn còn 47 giờ, hạn hoàn tất là 23:00 ngày 25/11. `upgrade_days = 2` lưu thời lượng; `completion_season_day` không còn dùng để chốt công trình mới.
- `FacilityUpgradeScheduler` kiểm tra mỗi phút cho tất cả world và chạy ngay khi khởi động để chốt công trình quá hạn lúc server tắt. Các công trình đủ 48 giờ được cập nhật trong transaction riêng sau khi khóa CLB; lỗi một công trình được ghi log và thử lại lượt sau. Khi khởi công công trình mới, backend cũng chốt công trình cũ đã đủ giờ trước khi kiểm tra lượt thi công.
- Trong lúc thi công, facility giữ cấp cũ. Khi đủ 48 giờ, hệ thống cập nhật cấp mới, `OPERATIONAL`, lịch sử `COMPLETED` và `completed_at`; không thu thêm phí. Chỉ dòng còn `IN_PROGRESS` được chốt nên chạy lại hoặc nhiều server không tăng cấp/cộng chỗ hai lần.
- API trả `active_upgrade` gồm `started_at`, `completes_at = started_at + 48h`, `server_time`, `remaining_seconds`, `days_remaining` làm tròn lên theo thời gian thực. Frontend đếm ngược giờ/phút/giây mỗi giây và tải lại dữ liệu khi đang thi công để nhận kết quả đã chốt.
- Cả nâng cơ sở và nâng sân dùng chung bảng `facility_upgrades`. `npm run test:facilities` kiểm thử tính phí, chống nâng đồng thời, rollback, tiến ngày, chuyển mùa và metadata bằng database giả lập.

### Mở rộng sân vận động

- `POST /clubs/:id/stadium/upgrade`: phí cố định **10.000.000 CASH**, tăng **5.000 chỗ/lần**, thi công **đủ 48 giờ thực**. Có thể mở rộng nhiều lần; số lượng ảnh minh họa không giới hạn số lần nâng. Sân đang thi công vẫn dùng sức chứa cũ.
- `stadiums.capacity` là sức chứa đã hoàn tất và đang phục vụ trận đấu. Dùng lại `facility_upgrades`, bổ sung `stadium_id`, `from_capacity`, `to_capacity`. Mỗi dòng tham chiếu đúng một đối tượng: nâng cơ sở dùng `facility_id`, `from_level_id`, `to_level_id`; nâng sân dùng `stadium_id`, sức chứa trước/sau, còn ba cột cơ sở để NULL. Backend ghi đúng bộ tham chiếu theo loại nâng cấp; không dùng CHECK trên các cột khóa ngoại CASCADE vì MySQL báo lỗi 3823.
- Khi khởi công, trong một transaction: khóa CLB và mùa, kiểm tra không có nâng cấp sân hoặc cơ sở khác, trừ tiền, lưu lịch sử mở rộng và một dòng `financial_transactions` (`type = FACILITY_UPGRADE`, `reference_type = STADIUM`, `reference_id = stadium_id`). Không cập nhật sức chứa lúc này.
- Khi đã qua `started_at + 48h`, scheduler cộng `5000` vào `stadiums.capacity` và chốt dòng `facility_upgrades` thành `COMPLETED` trong cùng transaction. Xử lý lại không cộng thêm chỗ hoặc thu thêm tiền. API chi tiết sân/CLB trả sức chứa hiện tại, sức chứa đích và hạn hoàn tất.
- Đổi sang thời gian thực dùng các cột hiện có, không cần migration hoặc import lại database. Các dòng đang `IN_PROGRESS` tính hạn từ `started_at` đã lưu; lịch sử đã `COMPLETED` giữ nguyên. Schema chuẩn trong `../qkaito_football_champion_schema.sql` tiếp tục dùng cho khởi tạo database mới.

## 🏛️ Kiến Trúc Phân Hệ (12 Modules)

| Phân hệ (Module) | Mô tả & Chức năng chính |
| :--- | :--- |
| **Auth & Users** | Đăng ký HLV, Đăng nhập nhận JWT Token, Lấy hồ sơ cá nhân (`/api/v1/auth`) |
| **Game World & Timeline** | Quản lý Thế giới/Server, Tiến độ mùa giải 40 ngày (Day Loop), Advance Day (`/api/v1/game-worlds`) |
| **Clubs & Facilities** | Danh sách CLB, Chi tiết CLB, Nhận quyền quản lý (`claim`), Sân vận động, Nâng cấp Cơ sở vật chất (`/api/v1/clubs`) |
| **Players & Squad** | Tìm kiếm cầu thủ, Chi tiết hồ sơ OVR & thuộc tính, Đội hình (Đội 1, Dự bị, Trẻ), Rao bán/cho mượn (`/api/v1/players`) |
| **Tactics & Formations** | Danh mục sơ đồ (4-3-3, 4-2-3-1...), Chỉ đạo chiến thuật (Mentality, Tempo, Pressing), Phân công đội hình xuất phát (`/api/v1/tactics`) |
| **Matches & Simulator** | Lịch thi đấu, Nộp đội hình, **Bộ mô phỏng trận đấu 90 phút** (bàn thắng, kiến tạo, thẻ phạt, chấn thương, rating, bán vé) (`/api/v1/matches`) |
| **Live Match Gateway** | WebSocket Gateway phát sự kiện trận đấu thời gian thực theo từng phút (`namespace: matches`) |
| **Competitions** | Danh sách giải đấu, Bảng xếp hạng (Standings), Vua phá lưới (Top Scorers), Vua kiến tạo (`/api/v1/competitions`) |
| **Transfers & Scouting** | Sàn chuyển nhượng, Đề nghị mua/mượn cầu thủ, Phê duyệt/từ chối, Tự động hạch toán tài chính (`/api/v1/transfers`) |
| **Finances & Currencies**| Quản lý số dư Tiền (CASH) & Vàng (GOLD), Sổ cái giao dịch chống trùng lặp (Idempotency), Cửa hàng đổi vàng (`/api/v1/finances`) |
| **Training** | Danh mục 20 bài tập chuyên sâu, Lên lịch tập luyện và phát triển chỉ số (`/api/v1/training`) |

---

## 📦 Cài Đặt & Chạy Hệ Thống

### 1. Yêu Cầu Môi Trường
- **Node.js**: v18+ (Đã kiểm thử trên Node v22)
- **MySQL Server**: v8.0+ đang chạy tại `127.0.0.1:3306`
- **Database**: `football_champion` đã được nạp dữ liệu từ thư mục `d:\backend\footballChampion`

### 2. Cấu Hình Môi Trường (.env)
Tạo file `.env` tại thư mục gốc:
```env
DATABASE_URL="mysql://root:root1234@127.0.0.1:3306/football_champion"
PORT=3000
JWT_SECRET="qkaito_football_champion_secret_jwt_key_2026"
JWT_EXPIRATION="7d"
CORS_ORIGIN="*"
```

### 3. Cài Đặt Gói & Sinh Prisma Client
```bash
npm install
npx prisma generate
```

### 4. Khởi Động Máy Chủ
```bash
# Chế độ phát triển (Hot Reload)
npm run start:dev

# Biên dịch mã nguồn
npm run build

# Chạy bản build sản xuất
npm run start:prod
```

## Tài chính theo mùa, phí hằng tuần và cổng Tiền & Gold

- `/finances` có hai tab: Tổng quan (số dư, tài trợ, chi phí tuần) và Thu chi mùa
  giải (hai danh sách vào/ra theo tuần, tính riêng CASH và GOLD, có đối chiếu số dư).
- `/wallet` mở từ dấu **+** cạnh cụm tiền/Gold. Hiện chỉ đổi Gold sang CASH;
  các nút nạp tiền/Gold bị vô hiệu hóa và chưa nối cổng thanh toán.
- `GET /finances/club/:clubId/season-report` chỉ trả sổ của mùa ACTIVE thuộc đúng
  thế giới và chủ CLB. Thu/chi nhóm theo `transaction_date` thực tế, từ thứ Hai
  đến Chủ nhật, múi giờ `UTC`; không nhóm theo `season_day`.
- Lương cầu thủ đang thi đấu tại CLB và HLV/nhân sự có hợp đồng CASH ACTIVE được
  cộng vào phí tuần. Hợp đồng gốc của cầu thủ đang cho CLB khác mượn không bị
  tính thêm; hợp đồng mượn tại CLB hiện tại được tính theo mức lương đã thỏa thuận.
- Bảo trì từng cơ sở đang ACTIVE/OPERATIONAL/UPGRADING là **cấp hiện tại × 50.000
  CASH/tuần**, dùng cấp đã sở hữu trong lúc nâng cấp. Phí trừ lúc **00:00 thứ Hai
  thực tế, giờ UTC+0**, độc lập với ngày game và chuyển mùa. Số dư CASH được phép
  âm khi phải thanh toán phí định kỳ, không âm thầm bỏ qua khoản phải trả.
- Bảo trì sân vận động là **sức chứa hiện có × 10 CASH/tuần**, cộng vào tổng phí và
  ghi khoản `STADIUM_MAINTENANCE` riêng khi thanh toán tuần thực tế. Sân đang mở
  rộng chỉ tính phần sức chứa đã hoàn thành, sân không có ghế không thu phí này.
- `WeeklyFinanceScheduler` kiểm tra mỗi phút và khi khởi động. Lần đầu cài đặt
  chỉ đánh dấu tuần hiện tại, bắt đầu thu từ thứ Hai tiếp theo. Nếu server ngừng
  qua đầu tuần, khi chạy lại thu một lần cho tuần thực tế hiện tại, không truy thu
  các tuần đã bỏ lỡ theo mức lương hiện tại.
- Khóa thế giới, dấu mốc `FINANCE_REAL_WEEK` trong `game_events` và khóa chống ghi
  trùng bảo đảm retry, nhiều worker và chuyển mùa không thu hai lần cùng tuần.
  Phí, số dư, ghi sổ và cập nhật dấu mốc chung transaction. Dấu mốc không bị xóa
  khi dọn sổ mùa cũ. Chuyển ngày game chỉ cấp trợ cấp 25.000 CASH/ngày như trước.
- Sau khi chuyển mùa và trả thưởng xong, xóa `financial_transactions` của các
  mùa trước và các dòng cũ chưa gắn mùa, chỉ trong thế giới đang chuyển. Giữ số
  dư, dữ liệu nghiệp vụ và biên nhận thưởng trong `club_bonuses` để không cộng
  tiền thưởng lần nữa nếu yêu cầu bị gửi lại.
- Các giao dịch mới (vé trận đấu, chỉnh sửa cầu thủ, đổi Gold, trợ cấp, phí tuần)
  đều gắn mùa/ngày. Giao dịch cũ thiếu `season_id` không bị đoán lại mùa; phần
  chênh lệch đối chiếu nằm trong số dư chuyển vào. Báo cáo không trộn Gold với CASH.
- Không thêm cấu trúc DB cho thay đổi này. Mọi thay đổi cấu trúc DB về sau vẫn
  phải lưu trong `qkaito_football_champion_schema.sql`, không dùng migration riêng.
- Kiểm thử: backend `npm run test:finances`, frontend v1/v2 `npm run test:finances`.

## Chỉnh sửa cầu thủ (v1 và v2)

- `GET /players/:id/edit-options` và `PUT /players/:id/profile` cần JWT và xác minh
  người dùng sở hữu CLB hiện tại của cầu thủ tại backend.
- Số áo 1–99 miễn phí; nếu số đã có chủ thì đổi giữa hai cầu thủ cùng đội.
  Đội một tách riêng, U19/U21 dùng chung nhóm Đội trẻ; Đội dự bị tách riêng.
- Chân thuận (`LEFT`, `RIGHT`, `BOTH`), chiều cao (cm), cân nặng (kg):
  **50 Gold cho từng mục thực sự thay đổi**; đổi cả ba là 150 Gold.
- Đổi áo, cập nhật hồ sơ, trừ Gold và ghi giao dịch Gold thực hiện trong cùng
  transaction. Gửi lại đúng giá trị đã lưu không bị trừ phí lần nữa.
- Dùng các cột hiện có trong `qkaito_football_champion_schema.sql`; không thêm
  migration hay tự cập nhật cấu trúc DB. Kiểm thử: `npm run test:player-edit`.

## Trạng thái đọc thông báo (v1 và v2)

Mọi thay đổi cấu trúc database được lưu tập trung trong
[`qkaito_football_champion_schema.sql`](../qkaito_football_champion_schema.sql),
bao gồm cột `club_news.read_at` và index `idx_club_news_read_at`.
Người dùng tự import file schema; backend không tự thay đổi cấu trúc database.
Prisma schema được giữ tương thích với file SQL, không dùng migration riêng.

Sau khi import, sinh lại Prisma Client. Trên Windows, dừng tiến trình backend
trước để tránh khóa DLL:

```bash
npx prisma generate
```

`club_news.read_at` lưu trạng thái đọc của hộp thư CLB, dùng chung cho v1/v2.
Tin cũ và tin mới mặc định chưa đọc. Chỉ HLV sở hữu CLB được đánh dấu đã đọc.
API danh sách hỗ trợ `readStatus=all|read|unread` cùng `page`, `limit` và trả
`unreadTotal` cho toàn hộp thư. Kiểm thử: `npm run test:news`.

## Giờ thi đấu

- League: 19:00, 19:30, 20:00, 20:30, 21:00 giờ địa phương.
- Cúp quốc gia, Siêu cúp và cúp châu lục: 10:00, 10:30, 11:00, 11:30, 12:00 giờ địa phương.
- U21: 17:00 giờ địa phương.

Vòng bảng U21 đá vòng tròn **một lượt**: 8 bảng × 4 đội, mỗi đội 3 trận vào
Day 7, 12, 17 (mỗi ngày một trận). Tổng vòng bảng 48 trận; không có lượt về.

Backend dùng múi giờ IANA theo quốc gia chủ nhà và ngày thi đấu, bao gồm giờ mùa hè.
Quốc gia có nhiều múi giờ dùng múi giờ đại diện trong `src/common/match-schedule.ts`.
Chung kết chưa có sân trung lập dùng quốc gia CLB được xếp chủ nhà.

`match_date` và `kickoff_time` lưu ngày/giờ server quốc tế (UTC+0), có điều chỉnh ngày
khi quy đổi qua nửa đêm. `season_day` vẫn là ngày vòng đấu theo lịch địa phương.
API trả `kickoff_time` dạng `HH:mm`; frontend hiển thị trực tiếp, không cộng múi giờ lần nữa.
Cron chuyển ngày chạy lúc 00:00 `UTC`.

Luồng khởi động Day 1 và chuyển mùa vẫn gọi bộ sinh lịch hiện tại.

Khi nâng cấp database đang dùng UTC+7: dừng backend, chạy `npm run migrate:utc`
để xem số bản ghi, sau đó `npm run migrate:utc:apply` và khởi động lại backend.
Migration chuyển toàn bộ ngày/giờ trận đã lưu lùi 7 giờ, giữ nguyên thời điểm bóng lăn
và `season_day`. Mốc thu phí tuần cũ chuyển sang thứ Hai 00:00 UTC để tránh thu phí lặp;
các timestamp giao dịch, nâng cấp và lịch sử vẫn giữ nguyên thời điểm thực tế.
Toàn bộ thay đổi và dấu hoàn tất `SYSTEM_TIME_UTC_V1` nằm trong một transaction;
chạy lại migration không trừ thêm 7 giờ.

Múi giờ hệ điều hành/MySQL có thể khác UTC. Các cột audit mặc định dùng
`UTC_TIMESTAMP()`; các trigger `fc_utc_*_updated` giữ hành vi tự cập nhật timestamp
khi dữ liệu thay đổi. Migration cập nhật các default/trigger của riêng database này,
không đổi múi giờ toàn máy chủ. DDL được MySQL commit riêng từng bước và có thể chạy lại
an toàn nếu bị ngắt; không chuyển lại ngày/giờ trận đã đánh dấu hoàn tất.

Kiểm thử: `npm run test:scheduling`.

---

## Hợp đồng tự do cuối ngày

Cron chuyển ngày hiện có chạy lúc `00:00 UTC` (`0 0 * * *`, tức 07:00 Việt Nam)
cho từng thế giới có mùa giải đang hoạt động. Trước khi chuyển ngày, hệ thống xét
offer `PENDING` của cầu thủ không có CLB và staff không có hợp đồng `ACTIVE`,
trong các ngày mở cửa chuyển nhượng (1–2, 18–19). Ngày 2 và 19 vẫn được xét
trước khi thị trường đóng. Thao tác chuyển ngày thủ công cũng dùng cùng luồng này.

Ưu tiên lương cao nhất, sau đó danh tiếng CLB, sau đó thời điểm gửi và ID offer.
Offer thắng được `ACCEPTED`, tạo hợp đồng; các offer còn lại bị `REJECTED`.
Cầu thủ tự do có phí chuyển nhượng bằng 0. Staff được giữ nguyên vai trò, lương,
thời hạn và phí lót tay trong offer; nếu CLB không đủ tiền lót tay thì xét offer kế tiếp.
Hợp đồng và kết quả offer được ghi trong cùng transaction với chuyển ngày.

Trước khi chạy backend mới trên database hiện có, áp dụng
`prisma/patches/20261213_free_agent_offers.sql` và
`prisma/patches/20261214_transfer_market_world_scope.sql`, sau đó chạy
`npm run prisma:generate`. Bản vá đầu cho phép CLB bán là `NULL` trong offer
và lịch sử của cầu thủ tự do. Bản vá thứ hai thêm index phục vụ truy vấn thị
trường trong từng thế giới.
Kiểm thử: `npm run test:transfers`.

## 📖 Swagger API Documentation

Sau khi khởi động server, truy cập tài liệu API tương tác tại:
👉 **[http://localhost:3000/api/docs](http://localhost:3000/api/docs)**

---

## ⚽ Bộ Mô Phỏng Trận Đấu (Match Simulation Engine)

Match Simulation Engine tự động tính toán diễn biến 90 phút dựa trên:
1. **Chỉ số Sức mạnh & Danh tiếng**: OVR cầu thủ, lợi thế sân nhà (+8% Home Advantage).
2. **Tỷ lệ Cơ hội & Bàn thắng**: Thuật toán Poisson-like tính toán đối kháng giữa hàng công và hàng thủ.
3. **Sinh Sự Kiện Trận Đấu**:
   - `GOAL` (kèm cầu thủ ghi bàn và cầu thủ kiến tạo)
   - `SHOT_SAVED` (dứt điểm nguy hiểm bị thủ môn cản phá)
   - `YELLOW_CARD` / `RED_CARD`
   - `INJURY`
4. **Hạch Toán Kinh Tế & Khán Giả**:
   - Tỷ lệ lấp đầy khán đài dựa trên danh tiếng 2 đội.
   - Tính toán doanh thu bán vé `attendance * ticket_price`.
   - Tự động cộng tiền mặt vào tài khoản CLB chủ nhà và ghi sổ cái `financial_transactions`.
5. **Phát Trực Tiếp Qua WebSocket**:
   - Client kết nối vào namespace `matches` và gửi `joinMatch`.
   - Nhận sự kiện thời gian thực qua event `matchEvent` và `matchFinished`.
