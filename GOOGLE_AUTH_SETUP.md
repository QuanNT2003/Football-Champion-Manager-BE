# Cấu hình đăng ký và đăng nhập Google

Luồng này dùng Google Identity Services (nút chọn tài khoản dạng popup). Google xác
thực người dùng rồi trả ID token chứa `sub`, email, tên và ảnh đại diện. Backend dùng
thư viện chính thức `google-auth-library` để kiểm tra chữ ký, issuer, audience, thời
hạn, email đã xác minh và nonce ngắn hạn của ứng dụng trước khi ghi DB.

## Mật khẩu và dữ liệu

- Tài khoản mới bằng Google không cần nhập mật khẩu game; `password_hash = NULL`.
  Ứng dụng không nhận hoặc lưu mật khẩu Google.
- `google_sub` là định danh Google duy nhất và ổn định; email không thay thế khóa này.
- Tự sinh `username` không trùng từ tên hồ sơ + hậu tố ngẫu nhiên. Lưu `email`,
  `display_name`, `avatar_url`, `status = ACTIVE`; ID và thời điểm dùng mặc định DB.
- Chỉ cập nhật tên hiển thị và ảnh khi đăng nhập lại. Google đổi email vẫn vào đúng
  tài khoản theo `sub`, không tự ghi đè email game đang lưu.
- Email trùng tài khoản game chưa liên kết: yêu cầu mật khẩu **tài khoản game hiện tại**
  để liên kết. Mật khẩu game cũ được giữ nguyên, dùng được cả hai cách đăng nhập.
  Không tự liên kết chỉ vì email trùng, kể cả địa chỉ Gmail.
- Tài khoản có CLB vào game như trước; tài khoản chưa có CLB vào màn chọn CLB.
  Không yêu cầu quyền Gmail, Drive, danh bạ hoặc quyền truy cập dữ liệu khác.

## 1. Chuẩn bị database

Mọi thay đổi cấu trúc nằm trong `../qkaito_football_champion_schema.sql`, tại bảng
`users`: thêm `google_sub` có unique index, `display_name`, cho phép `password_hash`
NULL. Prisma đã được cập nhật tương ứng. Người quản trị tự import cấu trúc phù hợp;
backend không chạy DDL và không có migration riêng. File SQL đầy đủ có DROP TABLE;
chỉ dùng toàn file khi chủ động tạo lại database. Với DB đang có dữ liệu, áp dụng
phần ALTER được ghi chú ở đầu chính file SQL đó.

Sau khi chuẩn bị database, tại backend chạy:

```powershell
npm install
npm run prisma:generate
```

## 2. Tạo OAuth Client ID

1. Mở [Google Cloud Console](https://console.cloud.google.com/), tạo/chọn project.
2. Trong **Google Auth Platform**, cấu hình Branding, Audience và thông tin liên hệ.
   Nếu ứng dụng ở chế độ Testing, thêm các tài khoản được dùng thử trong Test users.
3. Vào Clients, tạo OAuth client loại **Web application**.
4. Thêm **Authorized JavaScript origins** cho từng địa chỉ mở frontend, gồm đúng
   giao thức, host và port, không kèm đường dẫn. Ví dụ khi chạy local:
   `http://localhost`, `http://localhost:5173` và `http://localhost:5174`; chỉ thêm port thực tế đang dùng.
   Với production, thêm origin HTTPS của v1 và v2. Có thể dùng chung một Client ID.
5. Copy Client ID có đuôi `.apps.googleusercontent.com`.

Luồng popup JavaScript callback này không cần Authorized redirect URI hoặc Client
Secret. Không đưa Client Secret vào frontend hay gửi cho người dùng.

## 3. Bật backend và frontend

Thêm vào `footballChampion_BE/.env`:

```dotenv
GOOGLE_CLIENT_ID=your-web-client-id.apps.googleusercontent.com
```

Đặt `JWT_SECRET` thành chuỗi bí mật mạnh trước khi triển khai. Khởi động lại backend.
Frontend v1/v2 dùng `VITE_API_BASE_URL` như hiện tại; không cần khai báo Client ID
lần nữa vì nút Google lấy cấu hình công khai từ `GET /auth/google/config`.

- `GET /auth/google/config`: trả `clientId` và nonce ký bằng JWT, hạn 10 phút,
  `Cache-Control: no-store`; chưa cấu hình trả mã `GOOGLE_NOT_CONFIGURED`.
- `POST /auth/google`: nhận `{ credential, nonce, localPassword? }`; không tin các
  trường email/tên/ảnh từ client. Trả JWT và hồ sơ game như đăng nhập thường.
- Frontend nhận ID token bằng JavaScript callback và gửi JSON; ứng dụng lưu JWT
  game theo cơ chế hiện tại, không đăng nhập bằng cookie gửi tự động. Nonce được
  ràng buộc vào ID token và kiểm tra tại backend; không dùng endpoint làm Google
  redirect POST nhận form/cookie.
- Server cần truy cập Google để tải và cập nhật khóa ký. Trình duyệt cần tải được
  `https://accounts.google.com/gsi/client` và cho phép popup đăng nhập.
- Nếu dùng CSP, thêm các origin Google cần thiết theo tài liệu thiết lập bên dưới.
  Reverse proxy có COOP chặn popup cần cấu hình theo hướng dẫn Google.

Chưa có Client ID: màn đăng nhập hiển thị trạng thái Google chưa được cấu hình;
đăng nhập và đăng ký thường vẫn hoạt động. Khi có Client ID, chỉ thêm biến backend
và restart là nút hoạt động trên cả hai giao diện.

## 4. Kiểm tra

```powershell
# Backend: cả chữ ký RSA thật, audience, issuer, expiry, nonce, trùng email và chạy đồng thời
npm run test:auth
# Frontend v1/v2
npm run test:auth
npm run build
```

Khi có Client ID, thử bằng tài khoản Google mới, đăng nhập lại để xác nhận không tạo
trùng, liên kết email đã có tài khoản game bằng mật khẩu cũ, và chọn/hủy popup.
Các kiểm thử tự động dùng khóa RSA cục bộ; không chứng minh cấu hình Google Cloud
hay kết nối MySQL thật đã hoạt động.

Tài liệu Google: [Setup](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid),
[Verify ID tokens](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token),
[JavaScript API](https://developers.google.com/identity/gsi/web/reference/js-reference).
