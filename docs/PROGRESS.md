# Tiến độ: license-server (web quản lý VidMaster)

Cập nhật lần cuối: sau commit "hạn proxy tự tra + cột Hôm nay/Lỗi + proxy một ô". Đọc file này trước khi làm tiếp.

## Mô hình chung (đã chốt với người dùng)
- Máy chủ giữ bản gốc cấu hình kênh. Web và app đều sửa qua máy chủ, không bên nào giữ bản riêng.
- Cấu hình kênh: hai đầu cùng sửa được (web: mọi máy; app: chỉ máy của mình). Trạng thái chạy: app gửi lên, web chỉ xem.
- Hai nơi sửa cùng lúc: số `version` của kênh, người lưu sau nhận 409 "vừa được sửa ở nơi khác".
- App chỉ sửa kênh của máy mình, không đổi máy/chủ. App đổi được tên kênh (server kiểm trùng tên như khi tạo); app tự đổi thư mục/khoá cục bộ theo tên mới. Mất mạng thì app khóa nút sửa, không xếp hàng ghi bù.
- Gmail, mật khẩu Gmail, 2FA chỉ nằm trong app. User/mật khẩu proxy nằm trên máy chủ (mã hóa AES-256-GCM, purpose "proxy").
- Web là giám sát, không điều khiển máy từ xa.

## Đã xong
- Đăng nhập app bằng tài khoản admin cấp, hạn mức số máy mỗi tài khoản (`users.max_machines`), máy tự đăng ký.
- Thay Google Sheet hoàn toàn: kênh, video, trạng thái video, import Excel (đúng file Sheet cũ), nhân bản, thao tác hàng loạt, lịch sử 90 ngày, nhóm theo máy, khung chi tiết bên phải, lấy URL nguồn YouTube (một API key dùng chung ở tab Cấu hình).
- API cho app: `GET/PUT /api/app/channel-configs` (kèm định nghĩa trường để app tự dựng form), `/api/app/channels`, `/api/app/videos/status`. Hàm `doUpdate()` trong `channels.js` dùng chung cho web và app.
- Proxy nhập một ô `ip:port:user:pass` (hoặc `scheme://...`); `liftProxyCreds()` tách user/mật khẩu.
- Hạn proxy tự tra: `providers.findExpiry(addr)` hỏi lần lượt từng nhà cung cấp đang bật đến khi gặp đúng IP (khớp ip:port, hoặc khớp theo IP nếu IP đó chỉ thuộc một proxy). Kết quả lưu ở `channel_configs.proxy_exp_at/proxy_exp_prov`; trạng thái `searching/notfound` giữ trong bộ nhớ (`lookups`). Nút "Tra lại": `POST /api/channel-configs/:id/proxy-expiry`. Bỏ hạn nhập tay.
- Số liệu mỗi kênh (`videoStats`): `today` (đã up hôm nay, giờ VN), `perDay`, `errors`, `posted`, `total`, `waiting`, `fresh`. `today` đếm theo cột `channel_videos.posted_at`, chỉ ghi khi app báo video chuyển sang "✅"; video nhập từ Excel không tính.
- Bảng web: cột Hạn proxy, Hôm nay, Lỗi, Tổng; đầu mỗi máy có tổng up hôm nay và tổng lỗi.

## Việc còn lại / ý định
- **Chế độ 2** (người dùng hoãn): render, upload tay, tự đổi thumbnail, tự lên lịch, đồng hồ "còn mấy ngày đến lần up tiếp"; công tắc theo kênh cho thumbnail/lịch, app lắng nghe trạng thái.
- Web điều khiển máy: chỉ dạng công tắc/trạng thái app tự đọc, không lệnh từ xa tùy ý.
- Bảo mật nên làm sớm vì mật khẩu proxy đã nằm trên máy chủ: PBKDF2 đang 1000 vòng (quá yếu), chưa có 2FA cho admin, `JWT_SECRET` và `ADMIN_PASSWORD` chưa đặt trong `.env`.
- Triển khai: máy chủ production (`vidmaster.nbcuong.com`) phải chạy bản mới và dùng HTTPS trước khi phát hành app mới.
- Cần bạn kiểm: dữ liệu `sonDang` (id 2) có 15 kênh, 13.955 video; **số kênh bật hiện là 3, gốc trong Excel là 6** (bị tắt do test cũ, chưa bật lại). Chưa nhập mật khẩu proxy của `sonDang` (cần nhập lại Excel hoặc gõ `ip:port:user:pass` từng kênh). Chưa đặt API key YouTube dùng chung.
- 5 proxy của `sonDang` không khớp IP nào trong kho proxy.vn đã kết nối, nên hiện "Chưa rõ hạn" cho tới khi thêm đúng nhà cung cấp.
- Chưa thử với dịch vụ thật: proxy.vn thật, YouTube API thật, GPM, Telegram. Test đang dùng giả lập.

## Kiểm thử
- `npm test`: 95 test qua. Bài thử API và giao diện nằm trong lịch sử trò chuyện, chưa lưu thành test chính thức (cần bổ sung test cho `findExpiry`, `liftProxyCreds`, `videoStats.today`).
- Chạy: `node server.js` (cổng 3000). Tài khoản dev admin: `admin` / `admin123`.

## Cạm bẫy đã gặp
- Tạo file vá bằng heredoc dễ mất dấu `\` và dấu nháy; dùng công cụ Write rồi chạy bằng node, hoặc Edit trực tiếp.
- Hai token JWT cấp trong cùng một giây phải khác nhau (đã thêm `jti`).
- Giá trị bí mật được mã hóa với "purpose" riêng; giải mã phải dùng đúng purpose ("providers", "youtube", "proxy").
- Id modal `cv-bulk` trùng thanh thao tác hàng loạt, nên modal đổi tên máy dùng id `cv-move`.
