# TikTok Channel Checker

Công cụ web kiểm tra hàng loạt kênh TikTok (tối đa 50 kênh mỗi lượt) với giao diện chủ đạo màu xanh lá, không cần cài đặt dependency ngoài.

## Tính năng

- Nhập tối đa 50 username/link TikTok (hỗ trợ `@username`, `username`, link kênh đầy đủ, link rút gọn `vm.tiktok.com`).
- Kiểm tra song song 5 kênh mỗi lúc, hiển thị tiến độ và kết quả ngay khi từng kênh xong.
- Hiển thị trạng thái: Hoạt động, Riêng tư, Không tồn tại, Bị khóa, Không hợp lệ, Lỗi kiểm tra.
- Thống kê Followers, Likes, Video, Following, avatar, tên kênh, tick xác minh.
- Lọc theo trạng thái, tìm kiếm, kiểm tra lại từng kênh hoặc kiểm tra lại các kênh lỗi.
- Xuất kết quả ra CSV (mở tốt trong Excel) hoặc JSON.
- Tự lưu danh sách đã nhập vào trình duyệt.

## Chạy local

Yêu cầu Node.js 18 trở lên:

```bash
npm start
```

Mở `http://localhost:3000`.

## API

- `GET /api/health`
- `GET /api/check?username=<username|link>&force=1`
- `POST /api/check` với body `{ "username": "..." }`
- `POST /api/check-batch` với body `{ "accounts": ["..."], "concurrency": 5 }` (tối đa 50 tài khoản)

## Triển khai

Repo có thể deploy trực tiếp lên Render (Web Service):

- Build Command: để trống hoặc `npm install`
- Start Command: `npm start`
- Node version: 18+
- Server tự lắng nghe biến môi trường `PORT`.

## Lưu ý

Dữ liệu được đọc từ trang hồ sơ công khai của TikTok, có fallback qua nguồn phụ khi TikTok giới hạn tần suất. Kết quả có thể thay đổi theo thời điểm; nên kiểm tra lại nếu cần dữ liệu mới nhất.
