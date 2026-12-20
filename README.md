# TikTok Channel Checker

Công cụ web kiểm tra hàng loạt kênh TikTok (tối đa 50 kênh mỗi lượt) với giao diện chủ đạo màu xanh lá, không cần cài đặt dependency ngoài.

## Tính năng

- Chia danh sách thành 2 mục riêng biệt: **BKT** và **Mexico** (chuyển mục bằng 2 thẻ lớn ở đầu trang).
- **Tự động ghi nhớ từng kênh và kết quả kiểm tra** cho từng mục: lưu trên máy chủ (`data/channels.json`) và đồng thời lưu dự phòng trong trình duyệt (`localStorage`). Tải lại trang hoặc khởi động lại server vẫn còn nguyên danh sách, trạng thái và số liệu.
- Nhập tối đa 50 username/link TikTok mỗi mục (hỗ trợ `@username`, `username`, link kênh đầy đủ, link rút gọn `vm.tiktok.com`).
- Kiểm tra song song 5 kênh mỗi lúc, hiển thị tiến độ và kết quả ngay khi từng kênh xong.
- Hiển thị trạng thái: Hoạt động, Riêng tư, Không tồn tại, Bị khóa, Không hợp lệ, Lỗi kiểm tra.
- Thống kê Followers, Likes, avatar, tên kênh, tick xác minh.
- **Tổng view các video mới nhất đăng trong ngày** của mỗi kênh (tự động loại video ghim cũ; nếu hôm nay chưa đăng video mới thì tự động tính theo ngày đăng gần nhất để không bị tụt về 0).
- **Đánh dấu vương miện (👑)** cho các kênh có ít nhất 1 video đăng trong ngày vượt 1.000 view, kèm bộ lọc riêng để xem nhanh các kênh đạt vương miện.
- **Giữ lại toàn bộ dữ liệu cũ và hiển thị mức tăng/giảm (+/-)** so với lần kiểm tra trước cho tất cả số liệu (Followers, Likes, Tổng view video trong ngày). Số liệu hiển thị đầy đủ đến từng đơn vị (không làm tròn K/M), mỗi kênh lưu lịch sử tối đa 100 lần kiểm tra; nếu lần kiểm tra mới bị lỗi thì vẫn giữ nguyên số liệu cũ.
- Bảng kết quả có **thanh kéo ngang ở cả đầu bảng và khung cuộn cố định vừa màn hình** (kèm tiêu đề cột dính ở trên) giúp kéo ngang xem toàn bộ các cột mà không phải cuộn xuống cuối trang.
- Mỗi kênh có **ô Note ghi chú** và **ô Link kênh cần note nhiều dòng** riêng, tự động lưu lại cùng kênh.
- Kiểm tra lại tự động khi TikTok trả lỗi tạm thời hoặc chặn theo vùng IP (retry nhiều lần, đổi User-Agent, dùng nguồn đọc dự phòng r.jina.ai, đối chiếu nhiều nguồn trước khi kết luận) để tránh báo nhầm kênh đang hoạt động thành "Không tồn tại".
- Lọc theo trạng thái, tìm kiếm, kiểm tra lại từng kênh, xóa từng kênh, kiểm tra lại các kênh lỗi.
- Xuất kết quả ra CSV (mở tốt trong Excel) hoặc JSON theo từng mục, kèm tổng view video trong ngày, đánh dấu vương miện, note và link kênh.

## Chạy local

Yêu cầu Node.js 18 trở lên:

```bash
npm start
```

Mở `http://localhost:3000`.

## API

- `GET /api/health`
- `GET /api/channels` — tải danh sách kênh + kết quả đã lưu của 2 mục BKT/Mexico
- `PUT /api/channels` — lưu toàn bộ dữ liệu 2 mục, body `{ "groups": { "BKT": [...], "Mexico": [...] } }`
- `GET /api/check?username=<username|link>&force=1`
- `POST /api/check` với body `{ "username": "..." }`
- `POST /api/check-batch` với body `{ "accounts": ["..."], "concurrency": 5 }` (tối đa 50 tài khoản)

## Lưu trữ dữ liệu

- Mặc định dữ liệu lưu tại `data/channels.json` (đổi thư mục bằng biến môi trường `DATA_DIR`).
- Nếu deploy Render dùng ổ đĩa tạm (free plan), dữ liệu máy chủ có thể reset khi deploy lại; trình duyệt vẫn tự khôi phục từ `localStorage` và đồng bộ lại lên server. Muốn giữ dữ liệu máy chủ lâu dài trên Render, gắn Persistent Disk và đặt `DATA_DIR` trỏ vào thư mục mount.

## Triển khai

Repo có thể deploy trực tiếp lên Render (Web Service):

- Build Command: để trống hoặc `npm install`
- Start Command: `npm start`
- Node version: 18+
- Server tự lắng nghe biến môi trường `PORT`.

## Lưu ý

Dữ liệu được đọc từ trang hồ sơ công khai của TikTok, có fallback qua nguồn phụ khi TikTok giới hạn tần suất. Kết quả có thể thay đổi theo thời điểm; nên kiểm tra lại nếu cần dữ liệu mới nhất.
