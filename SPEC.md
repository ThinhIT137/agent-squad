# SPEC.md — GlassBox Agents (VS Code Extension)

## 1. Tổng quan dự án

Xây dựng một VS Code Extension tên **GlassBox Agents** (`agent-squad`) đóng vai trò trạm điều phối đa tác tử (Multi-Agent Role Orchestrator) trực tiếp bên trong VS Code.
Extension giải quyết điểm mù "hộp đen" khi phối hợp **Antigravity CLI (`agy`)** và **Codex CLI (`codex`)**: cho phép người dùng gán từng agent quản lý từng vị trí công việc (**BA**, **Developer**, **Tester**), hiển thị công khai nội dung prompt bàn giao giữa các agent trên Editor để người dùng kiểm duyệt trước khi gửi, và chạy từng agent trên các tab Terminal riêng biệt để theo dõi trực tiếp quá trình thực thi.

## 2. Tech Stack & Ràng buộc kỹ thuật

- **Ngôn ngữ:** TypeScript (strict mode), Node.js >= 20, `@types/vscode` (^1.90.0).
- **Bundler:** `esbuild` (build ra `dist/extension.js`, tốc độ nhanh, không dùng webpack).
- **Package Manager:** `pnpm`.
- **UI trong VS Code:** Sử dụng 100% Native VS Code API để nhẹ và ổn định:
    - **Activity Bar + Sidebar TreeView (`TeamTreeProvider`):** Quản lý danh sách Role, chọn Agent phụ trách, bật/tắt chế độ duyệt tay (`Human-in-the-Loop`), và mở nhanh các file prompt bàn giao.
    - **Center Editor Preview:** Tự động mở file Markdown chứa prompt do agent trước vừa sinh ra để người dùng đọc/chỉnh sửa trước khi đẩy sang agent sau.
    - **Dedicated VS Code Terminals:** Mỗi Role chạy trên một tab Terminal đặt tên riêng (`[BA]`, `[Developer]`, `[Tester]`) để xem log trực tiếp và có thể bấm `Ctrl+C` dừng khẩn cấp bất cứ lúc nào.
- **Tương thích Windows PowerShell:** Tuyệt đối KHÔNG truyền chuỗi prompt dài nhiều dòng trực tiếp qua tham số dòng lệnh. Toàn bộ prompt phải ghi ra file `.agent-team/*.md` và truyền chỉ thị ngắn gọn yêu cầu CLI đọc file đó.

## 3. Kiến trúc thư mục (Layered Architecture)

```text
agent-squad/
├── package.json                 # Khai báo extension manifest, views, commands, settings
├── tsconfig.json
├── esbuild.js                   # Script build extension host
├── README.md
└── src/
    ├── extension.ts             # Entry point: khởi tạo services, đăng ký TreeView & Commands
    ├── types/
    │   └── agent.ts             # Interfaces: RoleId, AgentEngine, RoleConfig, StepState, PipelineState
    ├── app/
    │   └── OrchestratorController.ts  # Điều phối luồng chạy BA -> Developer -> Tester & cổng duyệt tay
    ├── services/
    │   ├── StorageService.ts    # Quản lý thư mục .agent-team/, đọc/ghi config, handoff files & watcher
    │   ├── PromptBuilderService.ts # Sinh prompt theo vai trò (guardrails) và gói ngữ cảnh bàn giao
    │   └── CliRunnerService.ts  # Tạo/quản lý Terminal theo Role, chạy wrapper script gọi agy/codex
    └── providers/
        └── TeamTreeProvider.ts  # TreeDataProvider hiển thị bảng phân vai, trạng thái và file logs
```

## 4. Đặc tả chi tiết từng thành phần

### 4.1. Domain Models (`src/types/agent.ts`)

- `RoleId`: `'ba' | 'developer' | 'tester'`
- `AgentEngine`: `'agy' | 'codex' | 'none'`
- `StepStatus`: `'idle' | 'running' | 'waiting_approval' | 'completed' | 'failed'`
- `RoleConfig`:
    - `role`: `RoleId`
    - `title`: string (`"Business Analyst (BA)"`, `"Developer"`, `"Tester (QA)"`)
    - `engine`: `AgentEngine`
    - `status`: `StepStatus`
    - `outputFile`: string (ví dụ: `01-ba-handoff.md`, `02-dev-handoff.md`, `03-qa-report.md`)
- `PipelineConfig`:
    - `autoApprove`: boolean (mặc định `false` — dừng lại mở file prompt cho người dùng duyệt trước khi chạy bước tiếp theo)
    - `roles`: `Record<RoleId, RoleConfig>`

### 4.2. Cấu trúc thư mục runtime `.agent-team/` trong workspace người dùng

Khi kích hoạt trên một project, extension quản lý thư mục `.agent-team/` (tự thêm `.agent-team/` vào `.gitignore` nếu chưa có):

- `config.json`: Lưu cấu hình gán `Role -> AgentEngine` và cờ `autoApprove`.
- `00-user-request.md`: Yêu cầu gốc của người dùng.
- `01-ba-handoff.md`: Đặc tả kỹ thuật + câu prompt giao việc cho Developer do BA sinh ra.
- `02-dev-handoff.md`: Tóm tắt thay đổi code + câu prompt kiểm thử cho Tester do Developer sinh ra.
- `03-qa-report.md`: Kết quả chạy test / danh sách bug do Tester xuất ra.
- `.step-status.json`: File tín hiệu (sentinel) ghi `{ "role": "ba", "exitCode": 0, "finishedAt": "..." }` khi lệnh CLI kết thúc.

### 4.3. Cơ chế chạy CLI an toàn & bắt sự kiện hoàn thành (`CliRunnerService.ts`)

Để vừa hiển thị log trực tiếp trên VS Code Terminal vừa biết chính xác lúc nào `agy` hoặc `codex` chạy xong:

1. Mở hoặc tái sử dụng Terminal có tên `[GlassBox - ${roleTitle}]`.
2. Sinh một script tạm `.agent-team/.run-current.ps1` (trên Windows) hoặc `.run-current.sh` (trên Unix):
    - Nếu `engine === 'agy'`: gọi `agy -p "<chỉ thị ngắn đọc file input và ghi kết quả ra file output>"`
    - Nếu `engine === 'codex'`:
        - Với Role `developer`: gọi `codex exec -s workspace-write "<chỉ thị ngắn đọc file input và ghi kết quả ra file output>"`
        - Với Role `ba` hoặc `tester`: gọi `codex exec -s read-only "<chỉ thị ngắn đọc file input và ghi kết quả ra file output>"` (hoặc `workspace-write` cho Tester nếu cần tạo file test mới trong `tests/`).
    - Ngay sau khi CLI thoát, script ghi `$LASTEXITCODE` vào `.agent-team/.step-status.json`.
3. `StorageService` dùng `vscode.workspace.createFileSystemWatcher('**/.agent-team/.step-status.json')` để bắt sự kiện hoàn thành ngay lập tức.

### 4.4. Guardrails & Prompt Templates (`PromptBuilderService.ts`)

Mỗi role phải có khung ràng buộc rõ ràng khi tạo prompt đầu vào:

- **BA:** Chỉ phân tích codebase, làm rõ yêu cầu từ `00-user-request.md`, viết đặc tả nghiệp vụ và soạn sẵn **Prompt giao việc chi tiết cho Developer** lưu vào `01-ba-handoff.md`. Tuyệt đối không sửa source code.
- **Developer:** Đọc `01-ba-handoff.md`, triển khai code đúng phạm vi, sau đó ghi tóm tắt các file đã sửa và kịch bản cần test vào `02-dev-handoff.md`.
- **Tester:** Đọc `01-ba-handoff.md` và `02-dev-handoff.md`, viết/chạy test kiểm tra, ghi báo cáo kết quả vào `03-qa-report.md`. Không tự ý sửa code nghiệp vụ hoặc nới lỏng assertion để ép test xanh.

### 4.5. Luồng điều phối & Giao diện (`OrchestratorController.ts` & `TeamTreeProvider.ts`)

1. **Sidebar "GlassBox Agents"** hiển thị 3 nhóm chính:
    - **Roles Assignment:**
        - `BA` → `[Antigravity (agy)]` (click để đổi agent qua QuickPick)
        - `Developer` → `[Codex (codex)]` (click để đổi agent qua QuickPick)
        - `Tester` → `[Codex (codex)]` (click để đổi agent qua QuickPick)
    - **Workflow Controls:**
        - Nút `Start New Task` (nhập yêu cầu mới và chạy từ đầu)
        - Nút `Approve & Run Next Step` (sáng lên khi đang ở trạng thái `waiting_approval`)
        - Toggle `Mode: Manual Approval` / `Mode: Auto-Run`
    - **Handoff Prompts (Nhật ký giao việc):**
        - Liệt kê các file `00-user-request.md`, `01-ba-handoff.md`, `02-dev-handoff.md`, `03-qa-report.md` (click để mở xem ngay trên Editor).
2. **Luồng Handoff minh bạch (Điểm cốt lõi):**
    - Khi Role N chạy xong (`exitCode === 0`), extension tự động mở file handoff vừa tạo (ví dụ `01-ba-handoff.md`) ra khung Editor chính giữa để người dùng nhìn thấy rõ Antigravity vừa viết gì cho Codex.
    - Nếu `autoApprove === false`: chuyển trạng thái Role N+1 sang `waiting_approval` và hiện thông báo góc phải với 2 nút: **"Approve & Send to [Next Agent]"** và **"Edit Prompt"**.
    - Khi người dùng bấm **Approve**, extension lưu lại nội dung (kể cả phần người dùng vừa sửa tay trên Editor) và kích hoạt Terminal của Role N+1.

## 5. Yêu cầu đầu ra & Kiểm tra chất lượng

1. Khởi tạo đầy đủ toàn bộ mã nguồn sạch sẽ, có comment rõ ràng theo đúng cấu trúc thư mục ở Mục 3.
2. Cung cấp sẵn `.vscode/launch.json` và `.vscode/tasks.json` để người dùng chỉ cần mở repo trong VS Code và bấm `F5` là chạy ngay Extension Development Host để test.
3. Chạy `pnpm install` và `pnpm run compile` để xác nhận không có lỗi TypeScript hay lỗi bundle nào trước khi kết thúc.
