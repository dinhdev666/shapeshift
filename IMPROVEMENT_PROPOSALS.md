# Đề xuất cải tiến ShapeShift

Tài liệu này tổng hợp kết quả rà soát toàn bộ repository ShapeShift (mã nguồn runtime, worker, giao diện, hook fingerprint, test, CI và tài liệu). Mỗi đề xuất ghi rõ **vị trí**, **vấn đề** và **hướng xử lý**. Trạng thái ban đầu của tất cả hạng mục là chưa triển khai.

- **Ngày rà soát:** 2026-12-22
- **Nhánh cơ sở:** `main`
- **Baseline kiểm thử:** `pnpm test` pass toàn bộ — 157/157 nhóm kiểm tra cấu trúc, 2717/2717 unit test.
- **Phạm vi:** toàn bộ mã nguồn, cấu hình, test và tài liệu; không sửa mã nguồn trong lần rà soát này.
- **Quy ước:** `[ ]` = chưa xử lý, `[x]` = đã xử lý và xác minh.

---

## 1. Lỗi (Bugs)

### [ ] B01 — Kênh bắt tay MAIN-world bị trang web kiểm soát [Nghiêm trọng]

- **Vị trí:** `content/page_world_injector.ts:329-343`, `content/page_world_injector.ts:489-536`; `content/bootstrap.ts:752-767`; `content/stats_tracker.ts:400-411`.
- **Vấn đề:** Port “riêng tư” được chuyển qua `window.postMessage(..., [mainPort])`. Một script của trang đăng ký listener trên `window` trước bootstrap có thể nhận `event.ports[0]`, đọc/đóng port hoặc chủ động gửi `SS_INIT_PAGE_HOOKS` kèm `SS_CONFIG` do trang tự tạo. `sanitizeConfig()` cùng danh sách `CONFIG_BOOLEAN_KEYS` đều công khai; config giả với mọi cờ bảo vệ bằng `false` vẫn đủ điều kiện, đặt `ssInitialized = true` và `realmInstalled = true`, khiến bắt tay thật sau đó bị bỏ qua. Trang vừa tắt được bảo vệ vừa có dấu hiệu nhận diện extension.
- **Hướng xử lý:** Không dùng một sự kiện `window.postMessage` do trang quan sát được làm kênh tin cậy. Dùng kênh do extension kiểm soát (ví dụ truyền tham số qua `chrome.scripting.executeScript` vào MAIN world), hoặc thiết kế lại ranh giới tin cậy để payload/config do trang gửi không bao giờ chốt được trạng thái cài đặt. Bổ sung test hồi quy: trang giả mạo bắt tay/config trước thì boot thật vẫn cài đủ và không lộ seed.

### [x] B02 — DOM do trang kiểm soát có thể tắt toàn bộ bảo vệ [Cao]

- **Vị trí:** `core/antibot.ts:131-146`, `core/antibot.ts:188-192`; `content/bootstrap.ts:707-721`.
- **Vấn đề:** `hasChallengeMarkup()` đọc selector từ DOM hiện tại; bất kỳ marker nào khác `widget-markup` (ví dụ `form#challenge-form`, script orchestrate) đều được phân loại là trang thử thách. Bootstrap kiểm tra lại sau các bước async rồi trả `null` nếu bị chặn. Do đó chính trang web có thể thêm vài phần tử HTML để extension không cài hook nào. Đây vừa là bypass bảo vệ vừa là oracle phát hiện extension.
- **Hướng xử lý:** Không quyết định bỏ bảo vệ chỉ dựa trên DOM mà trang có thể sửa. Chỉ miễn trừ theo origin/path đáng tin cậy, hoặc yêu cầu bằng chứng trang không thể giả mạo. Thêm test chống bypass với DOM giả và test xác nhận trang thường bị tắt bảo vệ là lỗi.

### [x] B03 — Tiền tố `/cdn-cgi/` quá rộng [Trung bình]

- **Vị trí:** `core/antibot.ts:82-83`, `core/antibot.ts:179-186`.
- **Vấn đề:** Mọi đường dẫn bắt đầu bằng `/cdn-cgi/` đều bị coi là trang challenge, kể cả các route tiện ích hoặc ảnh của Cloudflare không phải trang thử thách. Các trang này miễn nhiễm bảo vệ chỉ vì đường dẫn.
- **Hướng xử lý:** Thu hẹp về các tiền tố challenge đã xác minh (ví dụ `/cdn-cgi/challenge-platform/`), tốt nhất kết hợp kiểm tra host/origin. Bổ sung test cho route `/cdn-cgi/image/` vẫn được bảo vệ.

### [x] B04 — Fallback xoay khi worker chết vi phạm hợp đồng thế hệ salt [Cao]

- **Vị trí:** `popup/popup.ts:324-352`, `popup/popup.ts:886-905`; `options/options.ts:4051-4070`.
- **Vấn đề:** Khi kênh gửi worker chết, fallback xóa salt rồi reload tab nhưng không tăng `ss_salt_generation`, không cập nhật `ss_rotation_info`. Tab đang mở có thể giữ seed cũ vì guard coi tem là hiện hành, trong khi UI báo xoay thành công. Với chế độ per-origin, xóa `ss_salt:<origin>` còn có thể chỉ làm salt quay về giá trị dẫn xuất cũ thay vì tạo danh tính mới. Hai bản cài đặt popup/options đã có dấu hiệu lệch nhau.
- **Hướng xử lý:** Đưa logic rotation dùng chung vào `ui/`; không tuyên bố thành công nếu chưa đổi được thế hệ/seed. Với fallback page-local, nên báo rõ giới hạn hoặc yêu cầu reload toàn bộ tab liên quan và đồng bộ lại trạng thái khi worker sống lại. Thêm test cho fallback ở cả popup và options.

### [x] B05 — Xoay per-origin bỏ sót iframe cùng origin nằm trong tab khác origin [Cao]

- **Vị trí:** `background/service-worker.ts:3188-3236`, đặc biệt điều kiện URL tại `:3203-3205`.
- **Vấn đề:** Khi tìm tab để đóng dấu thế hệ mới, mã chỉ xét URL của tab cấp cao nhất. Một iframe cùng origin với origin bị xoay nhưng nằm trong tab cấp cao nhất khác origin sẽ không được đóng dấu; iframe đó có thể tiếp tục dùng seed cũ sau khi salt đã đổi.
- **Hướng xử lý:** Xét mọi frame/document thuộc origin bị xoay (ví dụ qua `chrome.webNavigation` hoặc dữ liệu frame đã theo dõi), hoặc reload/đánh dấu mọi tab có chứa frame khớp origin. Bổ sung test mô phỏng tab khác origin nhúng iframe mục tiêu.

### [x] B06 — Kiểm tra thế hệ trong `getInstallSalt()` không có tác dụng [Trung bình]

- **Vị trí:** `background/service-worker.ts:3370-3388`, đặc biệt `:3372-3385`.
- **Vấn đề:** `generation === installSaltGeneration` được so sánh đồng bộ ngay sau khi tạo promise, trước khi đọc storage bất đồng bộ hoàn tất. Nếu việc xoay salt làm tăng thế hệ trong lúc đọc, promise cũ vẫn được lưu vào cache và có thể phục vụ salt trước xoay.
- **Hướng xử lý:** Kiểm tra lại thế hệ bên trong `.then()` sau khi đọc xong; nếu đã đổi thì bỏ cache và đọc lại, hoặc gắn thế hệ với từng kết quả và từ chối cache cũ. Thêm test mô phỏng invalidate xảy ra giữa lúc `storage.local.get` đang chờ.

### [x] B07 — Bỏ qua phản hồi thất bại của `notifyRotationConfigChanged()` [Trung bình]

- **Vị trí:** `options/options.ts:277-286`; các lời gọi tại `:372`, `:385`, `:844`, `:3219`, `:4009`; phía worker `background/service-worker.ts:591-600` và xử lý reply `:132-137`.
- **Vấn đề:** Hàm luôn trả `true` sau `sendMessage` kể cả khi worker trả `{success:false}` hoặc từ chối đặt lại alarm. Các caller bỏ qua giá trị trả về, nên giao diện vẫn báo đã lưu lịch xoay dù alarm không được cài lại.
- **Hướng xử lý:** Đọc kỹ reply, trả `false`/ném lỗi khi worker từ chối, và buộc caller hiển thị trạng thái lưu thất bại. Thêm test cho trường hợp worker trả `success:false`.

### [x] B08 — Nút xoay per-origin vẫn bật khi chế độ per-origin đang tắt [Thấp–Trung bình]

- **Vị trí:** `popup/popup.ts:388-411`, `:955-986`; `options/options.ts:2751-2786`; worker từ chối tại `background/service-worker.ts:3142-3148`.
- **Vấn đề:** Popup chỉ disable nút khi origin không bảo vệ được, không xét `perOriginFingerprint === false`. Người dùng bấm sẽ nhận lỗi `per-origin-disabled`; ở Options, nút rotate vẫn hiển thị khả dụng dù hành động chắc chắn bị từ chối.
- **Hướng xử lý:** Tính trạng thái khả dụng từ config và disable/ẩn nút kèm giải thích, hoặc đổi nhãn sang hành động xoay toàn cục nếu phù hợp. Giữ thông báo từ chối của worker như lớp bảo vệ cuối.

### [x] B09 — Worker shim che accessor gốc dù bề mặt bị tắt [Trung bình]

- **Vị trí:** `content/page_world_injector.ts:7202-7212`; `content/worker_shim.ts:86-87`.
- **Vấn đề:** Khi các cờ fuzz tắt, injector gửi giá trị thật `navigator.hardwareConcurrency`/`deviceMemory`; worker shim lại cài getter JavaScript cho các giá trị đó. Trong worker realm, getter trở thành non-native trong khi page world vẫn native, tạo dấu hiệu nhận diện và sai lệch giữa hai realm.
- **Hướng xử lý:** Với bề mặt bị tắt, gửi `undefined` để worker shim không cài đè accessor (theo đúng quy tắc đang dùng cho `platform`/`userAgent`), hoặc bỏ hẳn key khỏi payload. Thêm test đối chiếu descriptor giữa page và worker.

### [x] B10 — Parser font shorthand sai khi có khoảng trắng quanh dấu `/` [Trung bình]

- **Vị trí:** `content/hooks_fonts.ts:101-121`; bản sao `content/page_world_injector.ts:4510-4532`.
- **Vấn đề:** Với `font: "16px / 1.5 Arial"`, `rest` là `" / 1.5 Arial"`; sau khi tách `/` rồi tìm khoảng trắng bằng `/\s+/`, phần family bị cắt thành `"1.5 Arial"` thay vì `"Arial"`. Font hợp lệ bị coi là không nằm trong danh sách cho phép và bị thay bằng monospace, làm sai `measureText`/`document.fonts.check`.
- **Hướng xử lý:** Dùng một regex cho `size` + line-height tùy chọn (`/\b\d+(?:\.\d+)?(?:px|...)(?:\s*\/\s*\S+)?/`) hoặc parser token hóa rõ ràng, sau đó lấy phần còn lại làm danh sách family. Kiểm thử các biến thể `16px/1.5 Arial`, `16px / 1.5 Arial`, `16px/ 1.5 "Arial"`.

### [x] B11 — `SS_MAIN_SAMPLE` không có request id và rò listener khi timeout [Trung bình]

- **Vị trí:** `content/content_main.ts:292-320`; `content/page_world_injector.ts:464-487`.
- **Vấn đề:** Request không mang id nên kết quả đến muộn của một request đã timeout có thể được dùng cho request kế tiếp. Khi timeout, callback vẫn đăng ký trên `onMainMessage` vì `finish()` chỉ gọi `resolve`, không hủy timer và cũng chưa unsubscribe trong trường hợp này.
- **Hướng xử lý:** Thêm `requestId` vào request/result, đối chiếu trước khi resolve; lưu timer id và `clearTimeout` khi hoàn tất; luôn gọi hàm hủy đăng ký trong `finish()`. Thêm test hai request chồng nhau và timeout.

### [x] B12 — `build --out <dir>` kiểm tra sai thư mục [Trung bình]

- **Vị trí:** `scripts/build.ts:24-43`, `scripts/build.ts:73-83`; `scripts/verify.ts:3807`.
- **Vấn đề:** `--out` cho phép thư mục đích tùy ý, nhưng lần chạy gate thứ hai không truyền đường dẫn đó; `verify.ts` luôn kiểm tra `ROOT/dist`. Kết quả là gate fail do `dist/` cũ, hoặc pass trong khi thư mục vừa tạo chưa từng được đối chiếu độ mới/khớp nội dung.
- **Hướng xử lý:** Truyền `OUT` vào `verify.ts` (ví dụ `--out`), hoặc hạn chế `--out` chỉ còn `dist/` nếu không cần hỗ trợ tùy chỉnh. Bổ sung test build với thư mục tùy chỉnh.

### [x] B13 — Cổng kiểm tra timezone chỉ so một bảng và phụ thuộc tzdb của máy chạy [Trung bình]

- **Vị trí:** `scripts/regen-zones.ts:91-104`; phần gương tại `:106-183`; bước CI `.github/workflows/ci.yml:160-162`.
- **Vấn đề:** Chính comment của script nói so sánh theo tzdb máy chạy là không đáng tin trên CI, nhưng workflow vẫn chạy `regen:zones --check` như gate bắt buộc. Nhánh `--check` chỉ so `ZONE_SIGNATURES` trong `core/persona.ts` rồi thoát trước khi sinh/so hai bảng mirror trong `content/page_world_injector.ts`, nên bảng mirror lệch vẫn pass.
- **Hướng xử lý:** `--check` phải kiểm tra cả `PERSONA_ZONE_SIGNATURES` và `PERSONA_LOCALE_ZONES` khớp nguồn; tách kiểm tra tzdb khỏi gate mặc định hoặc ghim dữ liệu ICU/tzdata để tất định.

### [x] B14 — `watch.ts` rebuild sai khi filename null và bỏ sót thư mục con [Thấp]

- **Vị trí:** `scripts/watch.ts:67-72`, `scripts/watch.ts:83-93`.
- **Vấn đề:** Khi `fs.watch` trả `filename === null`, mã dùng đường dẫn thư mục gốc; đoạn đầu chuỗi rỗng nên `isRuntimePath` trả `true`, gây rebuild vô ích. Fallback khi không hỗ trợ recursive watch là non-recursive nên không theo dõi thay đổi trong thư mục con.
- **Hướng xử lý:** Xử lý tường minh `null`/`undefined`; fallback duyệt đệ quy hoặc tạo watcher cho từng thư mục con. Thêm test đơn vị cho `isRuntimePath` và nhánh fallback.

### [x] B15 — `bump-version` không thực sự atomic [Thấp]

- **Vị trí:** `scripts/bump-version.ts:8`, `:51`, `:63`.
- **Vấn đề:** Comment cam kết atomic nhưng `manifest.json` và `package.json` được ghi bằng hai lời gọi `writeFileSync` độc lập. Nếu lần ghi thứ hai lỗi, hai tệp lệch phiên bản vĩnh viễn.
- **Hướng xử lý:** Ghi cả hai ra tệp tạm rồi rename, hoặc đọc/kiểm tra lại cả hai trước khi báo thành công; có thể thêm bước rollback khi ghi tệp thứ hai thất bại.

### [x] B16 — Xóa override theo origin không đưa config sống về trạng thái gốc [Trung bình]

- **Vị trí:** `core/config.ts:1095-1123`, cụ thể nhánh `if (!next) return...` tại `:1116`.
- **Vấn đề:** Khi `ssSetOriginOverrides` được gọi với entry rỗng, mã chỉ ghi nhận đăng ký đã xóa rồi trả lại object `live` hiện tại. Các giá trị đã được `ssApplySiteOverrides` áp trước đó vẫn còn trong object sống cho tới lần `ssLoadConfig` kế tiếp, nên hook đọc config trong khoảng thời gian đó vẫn thấy override cũ.
- **Hướng xử lý:** Lưu config nền (trước khi áp override) trong đăng ký hiện tại và phát lại bản nền khi clear; hoặc gọi lại pipeline normalize/merge để dựng config từ nguồn gốc. Sửa test hiện gọi `ssLoadConfig()` trước khi assert để bắt được lỗi này.

### [x] B17 — Checklist PR trong CONTRIBUTING đánh số thiếu bước 5 [Thấp]

- **Vị trí:** `CONTRIBUTING.md:361-364`.
- **Vấn đề:** Danh sách đánh số 1, 2, 3, 4, 6, 7 nên người đọc thấy thiếu một bước và có thể bỏ sót tiêu chí tương ứng.
- **Hướng xử lý:** Đánh số lại liên tục hoặc dùng danh sách không đánh số.

### [x] B18 — Exporter canvas ở ISOLATED dùng mẫu snapshot/restore dễ ghi đè [Thấp]

- **Vị trí:** `content/hooks_canvas.ts:242-279`, `:304-325`, `:337-382`; so sánh bản MAIN `content/page_world_injector.ts:2126-2164`, `:2229-2275`.
- **Vấn đề:** `toBlob`/`convertToBlob` bất đồng bộ; mẫu snapshot rồi `putImageData`/`restore` có thể chồng lấn với lần encode hoặc thao tác vẽ khác, làm nhiễu dữ liệu. Ảnh hưởng chính là self-test vì ISOLATED không được page quan sát, nhưng vẫn che giấu lỗi chẩn đoán.
- **Hướng xử lý:** Chuyển sử dụng bản sao canvas nháp giống MAIN hoặc bỏ exporter trùng lặp ở ISOLATED, chỉ giữ phần dẫn xuất dùng chung.

---

## 2. Cải tiến (Improvements)

### [x] I01 — Hợp nhất logic fallback rotation giữa popup và options

- **Vị trí:** `popup/popup.ts:324-352`; `options/options.ts:4051-4070`; thư mục dùng chung `ui/`.
- **Vấn đề:** Hai controller mang bản sao gần giống nhau của cùng quy trình và đã lệch hành vi; sửa một bên dễ bỏ sót bên kia.
- **Hướng xử lý:** Đưa helper `runFallbackRotation`/`rotationSaltKeys` vào `ui/` (cùng cơ chế `site-settings.ts`, `dom.ts`, `copy.ts`) và để cả hai trang nạp trước controller. Kiểm thử tính duy nhất của định nghĩa.

### [ ] I02 — Sinh bảng dùng chung giữa core và MAIN-world thay vì chép tay

- **Vị trí:** `core/persona.ts:23-28`, `core/chrome-versions.ts:21-24`, `core/shared-tables.ts:13-17`; các bản sao trong `content/page_world_injector.ts` và các hook như `content/hooks_timezone.ts:47-50`, `content/hooks_fonts.ts:32-86`, `content/hooks_useragent.ts:112-143`.
- **Vấn đề:** Dữ liệu bảng (zones, fonts, Chrome versions, GPU) bị duy trì ở nhiều nơi; test parity chỉ giảm thiểu chứ không loại bỏ nguy cơ lệch. Mỗi lần cập nhật phải sửa đồng bộ nhiều tệp.
- **Hướng xử lý:** Tạo bước sinh mã tất định từ one-source trong `scripts/` cho các bảng dùng ở cả hai world, tương tự `regen:zones`, và thêm gate kiểm tra đầu ra không lệch. Với dữ liệu nhỏ có thể export từ module chung.

### [ ] I03 — Tách `page_world_injector.ts` thành các module theo bề mặt

- **Vị trí:** `content/page_world_injector.ts` (8757 dòng, một IIFE lớn).
- **Vấn đề:** Tệp quá lớn làm tăng thời gian đọc, rủi ro conflict, khó cô lập lỗi và khó chạy unit test cho từng hook MAIN-world.
- **Hướng xử lý:** Chia thành các phần preview/persona/canvas/audio/webgl/media/navigator/timezone/workers... rồi ghép theo thứ tự xác định ở bước build, giữ nguyên output runtime. Bổ sung kiểm tra thứ tự ghép và kích thước/khả năng parse.

### [ ] I04 — Giảm phụ thuộc vào test khóa chuỗi nguồn

- **Vị trí:** `scripts/test.ts:268-269`, `:305-310`, `:546-556`; `scripts/verify.ts:3635-3966` và nhiều bộ test dùng `new Function`/trích nguồn.
- **Vấn đề:** Nhiều test chỉ pass khi văn bản mã còn đúng chuỗi; đổi tên biến hoặc format vô hại có thể làm fail, ngược lại mã lỗi vẫn pass nếu chuỗi còn. Bộ test ngày càng lớn và khó bảo trì.
- **Hướng xử lý:** Chuyển các hook/helper thuần sang module có thể import và test hành vi trực tiếp; dùng AST cho kiểm tra cấu trúc; giữ số ít contract pin có chủ đích. Có thể chạy song song hai loại kiểm tra để chuyển đổi dần.

### [ ] I05 — Bật dần TypeScript strict trên toàn runtime và tooling

- **Vị trí:** `tsconfig.json:8-10` (`strict: false`, `noImplicitAny: false`), các tsconfig khác kế thừa.
- **Vấn đề:** `pnpm run typecheck` pass nhưng không bắt lỗi nullability hoặc `any` ngầm, làm giảm giá trị của việc chuyển sang TypeScript.
- **Hướng xử lý:** Bật tối thiểu `noImplicitAny`; sau đó bật `strict` theo từng thư mục/ưu tiên (`core`, `ui`, `background`, `content`, `scripts`) với danh sách ngoại lệ tạm thời nếu cần. Thêm gate CI theo mức đã đạt.

### [ ] I06 — Siết CSP và giảm quyền xin cấp phát

- **Vị trí:** `manifest.json:11-19`, `manifest.json:145-147`.
- **Vấn đề:** CSP chưa có `default-src`/`connect-src 'none'`, nên tuyên bố offline chủ yếu dựa vào kỷ luật mã. Đồng thời `browsingData` và `notifications` được xin vô điều kiện dù chỉ dùng cho tính năng người dùng bật.
- **Hướng xử lý:** Thêm `default-src 'none'; connect-src 'none'` cùng các nguồn local cần thiết (`script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`...). Cân nhắc chuyển quyền xóa dữ liệu/thông báo sang `optional_permissions`, xin khi người dùng bật tính năng. Kiểm tra lại bằng test manifest và e2e.

### [x] I07 — Giảm cấp phát trong vòng KDF

- **Vị trí:** `core/hash.ts:99-116`.
- **Vấn đề:** `mixString()` tạo chuỗi trong mỗi vòng lặp (tới 1000 vòng), lặp lại cho từng frame/realm ở document-start.
- **Hướng xử lý:** Dùng phép trộn số nguyên không cấp phát chuỗi trong vòng lặp; nếu thay đổi giá trị dẫn xuất thì chủ động cập nhật vector kiểm thử determinism và ghi rõ phiên bản tương thích.

### [x] I08 — Reload nhiều tab song song có giới hạn

- **Vị trí:** `background/service-worker.ts:3583-3604`; `popup/popup.ts:279-283`; `options/options.ts` các vòng reload.
- **Vấn đề:** Các vòng `await chrome.tabs.reload` tuần tự khiến rotation toàn cục chậm theo số tab; worker có thể chết hoặc UI timeout trước khi reload xong.
- **Hướng xử lý:** Dùng hàng đợi giới hạn đồng thời (ví dụ 4–6 tab), tổng hợp lỗi từng tab; chia sẻ helper giữa worker/UI nếu khả thi. Đo lại hành vi khi nhiều tab.

### [x] I09 — Hàng đợi Sites/Overrides không cập nhật khi focus nằm trong danh sách

- **Vị trí:** `options/options.ts:3545-3556`.
- **Vấn đề:** Khi focus ở trong `siteList` hoặc `overrideList`, thao tác refresh bị bỏ qua; người dùng có thể thấy dữ liệu cũ cho tới khi rời focus hoặc reload trang.
- **Hướng xử lý:** Không bỏ qua toàn bộ refresh; cập nhật in-place các hàng không chứa focus hoặc ghi nhận yêu cầu refresh trì hoãn rồi chạy lại khi focus rời danh sách. Bổ sung test tương tác.

### [x] I10 — Đồng bộ trường của diagnostics export

- **Vị trí:** `options/options.ts:604-632` (`buildDiagnosticsPayload`) so với `options/options.ts:2415-2427`.
- **Vấn đề:** Hai đường xuất dữ liệu chẩn đoán tạo payload khác nhau (thiếu `version`/`scope`), gây khó khăn khi đối chiếu báo lỗi.
- **Hướng xử lý:** Dùng một hàm dựng payload duy nhất cho mọi nút/download; thêm test so khóa của payload.

### [x] I11 — Thay danh sách đen scheme bằng allowlist `https?:` cho tab reload

- **Vị trí:** `background/service-worker.ts:3576-3579`.
- **Vấn đề:** `isReloadable()` dùng cách loại trừ scheme; khi có scheme mới hoặc URL lạ, hành vi có thể thay đổi ngoài ý muốn và gọi reload hỏng.
- **Hướng xử lý:** Dùng allowlist `^https?:` (theo đúng phạm vi origin bảo vệ được) và test các scheme `chrome:`, `file:`, `about:`, `data:`.

### [x] I12 — Bảo vệ lời gọi tracker/timing trong `hook_support.ts`

- **Vị trí:** `content/hook_support.ts:81-84`, `:102-135`.
- **Vấn đề:** Các helper chỉ kiểm tra `typeof` trước khi gọi; nếu tracker hoặc đồng hồ bị thay bằng hàm ném lỗi, exception sẽ thoát qua getter đã patch và làm hỏng trang hoặc lộ dấu vết.
- **Hướng xử lý:** Bọc từng lời gọi trong `try/catch` và giữ nguyên giá trị trả về của hook; thêm test với tracker/timing ném lỗi.

### [x] I13 — Xử lý `seedEpoch` hiện chỉ tăng mà không được đọc

- **Vị trí:** `core/hash.ts:191-192`, `:219`; các nơi tăng `core/config.ts:1369`, `core/salts.ts:544`; khai báo `core/global-types.d.ts:51`, `core/stealth.ts:111`; test `scripts/tests/config.ts:1447`.
- **Vấn đề:** API epoch được tăng nhưng không có consumer nào đọc; comment mô tả nó như điểm quan sát nhưng thực tế là mã chết, dễ gây hiểu nhầm về cơ chế cache.
- **Hướng xử lý:** Hoặc công khai getter và dùng ở nơi cần phát hiện thay đổi seed, hoặc xóa API/khai báo/test liên quan để giảm bề mặt trạng thái không cần thiết.

### [ ] I14 — E2E nên ghi qua giao thức production và tránh sleep cứng

- **Vị trí:** `tests/e2e/helpers.ts:222-243`, `:260-280`, các `waitForTimeout` tại `:175`, `:350`; `tests/e2e/round8.spec.ts:411`; `tests/e2e/ui.spec.ts:192`.
- **Vấn đề:** Helper ghi thẳng `ss_site_settings`/`ssConfig` vào storage bỏ qua queue/delta của worker nên không bắt được lỗi merge; nhiều sleep cứng làm test chậm và flaky khi máy tải.
- **Hướng xử lý:** Ghi qua message `SS_UPDATE_SITE_SETTING` hoặc thao tác UI thật; thay sleep bằng chờ điều kiện DOM/storage hoặc `expect.poll`.

### [x] I15 — Dependabot chỉ theo dõi GitHub Actions

- **Vị trí:** `.github/dependabot.yml:7-16`.
- **Vấn đề:** DevDependencies (ESLint, TypeScript, Playwright, tsx...) không có lịch cập nhật tự động; chúng sẽ lạc hậu và có thể mang lỗ hổng đã biết.
- **Hướng xử lý:** Thêm ecosystem `npm` theo nhóm, prefix/scope commit theo quy ước (`chore(deps): ...`), giới hạn PR mở để tránh nhiễu.

### [x] I16 — Nén ZIP phát hành

- **Vị trí:** `scripts/lib/zip.ts:6-8`, `:27`.
- **Vấn đề:** Mọi entry dùng `METHOD_STORE`, làm artifact Web Store phình to không cần thiết dù nội dung JS/CSS/icon rất nén tốt.
- **Hướng xử lý:** Dùng `zlib.deflateRawSync` với mức nén cố định để giữ tính reproducible; kiểm tra CRC/size và test giải nén.

### [x] I17 — Bổ sung bộ luật TypeScript hữu ích cho ESLint

- **Vị trí:** `eslint.config.ts:233-258`, vùng runtime `:36-47`.
- **Vấn đề:** Cấu hình scripts gần như chỉ bắt biến thừa và redeclare; không bật các luật recommended của typescript-eslint nên nhiều lỗi logic/kiểu phổ biến lọt qua ESLint (dù tsc bắt được một phần).
- **Hướng xử lý:** Kế thừa `tseslint.configs.recommended` cho scripts/tests, xử lý dần các cảnh báo; giữ nguyên phân tách runtime build JS như thiết kế hiện tại.

### [x] I18 — Kiểm tra liên kết tài liệu tự động

- **Vị trí:** `scripts/verify.ts:1730-1915`.
- **Vấn đề:** Gate tài liệu chỉ chặn các cụm từ cũ; link tương đối hoặc anchor hỏng trong README/CONTRIBUTING/SECURITY có thể tồn tại lâu mà không bị phát hiện.
- **Hướng xử lý:** Thêm bước kiểm tra link tương đối/anchor của các tệp Markdown gốc vào `verify` hoặc một script riêng chạy trong CI.

---

## 3. Tính năng có thể bổ sung (Features)

### [x] F01 — Hành động “Reload stale tabs now”

- **Vị trí:** `background/service-worker.ts:3583-3604`, `:3565-3579`; `popup/`, `options/`.
- **Vấn đề:** Sau khi salt/xoay thay đổi, người dùng không có cách chủ động reload các tab đang giữ thế hệ cũ ngoài việc chờ guard hoặc thao tác từng tab.
- **Hướng xử lý:** Thêm nút trong Options (và có thể popup) gửi message worker thực thi `reloadStaleTabs()`, trả về số tab đã reload/lỗi; hiển thị kết quả và test trạng thái không có tab stale.

### [x] F02 — Hiển thị trạng thái lịch xoay và alarm trong Diagnostics

- **Vị trí:** `background/service-worker.ts:986-1005`, `:2621+`, `:2776+`; `options/options.ts:604-632` và vùng Diagnostics.
- **Vấn đề:** Worker đã tính lịch/chu kỳ xoay nhưng UI chẩn đoán chưa hiển thị đầy đủ `alarmArmed`, danh sách origin, thời điểm xoay kế tiếp; người dùng khó biết vì sao xoay không diễn ra.
- **Hướng xử lý:** Đưa các trường này vào payload chẩn đoán và render thành bảng/mục thời gian rõ ràng; thêm test cho trạng thái alarm bật/tắt và lịch per-origin.

### [ ] F03 — Chế độ fail-closed khi không đọc/ghi được cấu hình hoặc salt

- **Vị trí:** `core/salts.ts:259-280`; `core/config.ts` fallback khi thiếu config.
- **Vấn đề:** Khi storage lỗi, salt tạm được tạo mới mỗi lần tải và có thể dẫn tới danh tính không ổn định; người dùng không được cảnh báo rõ và không có lựa chọn ưu tiên an toàn.
- **Hướng xử lý:** Thêm tùy chọn “fail closed” (không spoof nếu không có salt/config tin cậy) cạnh chế độ “dùng mặc định an toàn” hiện tại, kèm diagnostics và test cho cả hai hành vi.

### [x] F04 — Mở rộng ma trận self-test và đối chiếu hai world

- **Vị trí:** `content/page_world_injector.ts:359-463`; `content/content_main.ts:292-320`; `content/test_fingerprint.ts`.
- **Vấn đề:** `MAIN_SAMPLE_SURFACES` chỉ phủ 9 surface; nhiều bề mặt quảng cáo như WebRTC, mediaDevices, touch, sensors, detection, pin, WebGL2 chưa có mẫu đối chiếu, nên lỗi lệch giữa self-test và page thực có thể bị bỏ qua.
- **Hướng xử lý:** Bổ sung sampler cho từng surface còn lại, dùng chung một đặc tả trường/khoá giữa hai phía (có thể sinh tự động), hiển thị ma trận pass/fail/mismatch theo surface trong Diagnostics.

### [ ] F05 — Hỗ trợ fingerprint trong worker realm cho canvas/WebGL

- **Vị trí:** `content/worker_shim.ts:14-405`.
- **Vấn đề:** Worker shim hiện chỉ che `navigator`/`Intl`/`Date`; worker dùng OffscreenCanvas, `getImageData`, `convertToBlob` hoặc WebGL có thể quan sát giá trị thật, tạo lệch giữa page và worker.
- **Hướng xử lý:** Bổ sung patch tương ứng cho OffscreenCanvas/WebGL trong worker shim, dùng cùng seed/PRNG và bảng surface hiện có; thêm test khẳng định giá trị worker khớp page theo cùng config.

### [ ] F06 — Trạng thái bảo vệ theo tab và cảnh báo hook không cài được

- **Vị trí:** `background/service-worker.ts` (theo dõi `ss_tab_gen_*`, diagnostics), `popup/popup.ts`, `options/options.ts`.
- **Vấn đề:** Diagnostics hiện chủ yếu ở mức phiên/cửa sổ; người dùng khó biết ngay tab nào đang không được bảo vệ do bootstrap/challenge/lỗi hook.
- **Hướng xử lý:** Lưu trạng thái cài đặt theo tab/frame (đã sanitise), hiển thị cảnh báo trong popup cho tab hiện tại và danh sách tab lỗi trong Options; bổ sung test cho tab bình thường, tab challenge và tab lỗi storage.

### [x] F07 — Đo độ phủ test và ngưỡng tối thiểu trong CI

- **Vị trí:** `package.json:31-51`; `.github/workflows/ci.yml:124-125`.
- **Vấn đề:** Chưa có công cụ coverage/threshold; bộ test lớn nhưng nhánh mới không có test vẫn được pass mà không có tín hiệu.
- **Hướng xử lý:** Thêm `c8` (hoặc tương đương) bọc lệnh unit test, xuất báo cáo, đặt ngưỡng ban đầu theo mức hiện tại rồi tăng dần; upload báo cáo trong CI.

### [x] F08 — Cổng quét an toàn phụ thuộc và workflow bảo mật

- **Vị trí:** `.github/workflows/` (hiện chỉ có `ci.yml`, `commit-lint.yml`); `package.json`.
- **Vấn đề:** Không có `pnpm audit`, dependency review hay CodeQL; devDependencies và dependency gián tiếp không được kiểm tra tự động.
- **Hướng xử lý:** Thêm workflow dependency review cho PR và bước audit định kỳ cho phụ thuộc phát triển; cấu hình Dependabot tập trung (xem I15).

### [x] F09 — Cài git hook kiểm tra commit message tại local

- **Vị trí:** `.github/workflows/commit-lint.yml`; `scripts/commit-msg.ts`; `CONTRIBUTING.md` mục commit.
- **Vấn đề:** Người đóng góp chỉ biết commit sai chuẩn sau khi push vì kiểm tra chỉ ở CI.
- **Hướng xử lý:** Cung cấp script cài hook `commit-msg` gọi `scripts/commit-msg.ts --file` (ví dụ qua `core.hooksPath` hoặc lệnh chuẩn bị), tài liệu hóa trong CONTRIBUTING/README.

### [x] F10 — Upload artifact ZIP và tự động hóa phát hành từ CI

- **Vị trí:** `.github/workflows/ci.yml:152-154`; `scripts/build.ts` (tùy chọn `--zip`).
- **Vấn đề:** CI chạy build ZIP để chứng minh script hoạt động nhưng artifact không được lưu hay gắn với release; phải build lại thủ công khi phát hành.
- **Hướng xử lý:** Upload ZIP cho tag/release (và tùy chọn artifact cho mọi nhánh); cân nhắc tạo GitHub Release khi tag `v*`, ký/kiểm tra checksum.

---

## Ghi chú kiểm chứng và thứ tự ưu tiên

- **Ưu tiên 1 (bảo mật/bypass):** B01, B02, B03, B05, B04.
- **Ưu tiên 2 (hợp đồng xoay danh tính/đồng bộ):** B06, B07, B08, B16, I01, I11.
- **Ưu tiên 3 (chất lượng/chẩn đoán):** B09, B10, B11, B18, I09, I10, F01, F02, F04.
- **Ưu tiên 4 (tooling/CI/tài liệu):** B12–B15, B17, I04–I08, I12–I18, F03, F05–F10.
- Khi triển khai từng hạng mục: cập nhật `[ ]` thành `[x]` trong tệp này, chạy `pnpm test` (và các gate liên quan như `pnpm run typecheck`, `pnpm run lint`, `pnpm run bench`, e2e nếu có), rồi mới coi là hoàn tất.
