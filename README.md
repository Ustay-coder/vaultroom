# Vaultroom

Vaultroom is an open-source, self-hosted space where several people edit an Obsidian vault together in the browser. The notes stay as plain Markdown files in Git format, and you can take everything out at any time with `git clone` or as a ZIP. Vaultroom stores them itself, or in your own GitHub repository if you prefer. This repository also contains the Obsidian plugin that copies your vault to your Vaultroom site. See [Obsidian plugin (English)](#obsidian-plugin-english) for what the plugin does, what it sends, and what you need. The rest of this page is in Korean.

옵시디언 볼트를 여러 명이 브라우저에서 함께 편집하는 오픈소스 문서 공간입니다.

문서 원본은 마크다운 파일이고, 고친 기록은 Git 커밋으로 남습니다. 언제든 `git clone`이나 ZIP으로 전부 꺼낼 수 있습니다. 문서는 Vaultroom에 직접 두거나 내 GitHub 저장소에 둡니다.

> 아직 시제품입니다. 사용자별 권한이 없습니다. 중요한 문서에는 쓰지 마세요.

## 되는 것

- 여러 명이 같은 문서를 동시에 편집하고 서로의 커서를 봅니다.
- 웹에서 쓰는 동안 옵시디언이나 Git에서 같은 낱말을 다르게 고쳤으면 두 글을 두 줄로 남기고, 겹친 곳마다 누구의 글을 남길지 고르게 합니다. 인터넷이 끊긴 채 쓴 글이 그사이 다른 사람이 쓴 글과 겹쳐도 같습니다.
- 폴더 목록에서 문서를 열고, 새 문서를 만들고, 이름과 폴더를 바꿉니다. 그 문서를 가리키던 다른 문서의 링크도 같은 커밋에서 고칩니다.
- 폴더 칸에 없는 폴더를 적으면 바로 만들지 않고 한 번 묻습니다. 잘못 적은 것 같으면 비슷한 폴더를 보여 줍니다.
- 목록은 지금 연 문서의 폴더만 펼쳐 보여 줍니다. 펼친 폴더와 보던 위치는 탭을 닫을 때까지 기억합니다.
- 폴더 이름 옆의 ✎로 폴더의 이름과 위치를 바꿉니다. 안에 있는 파일과 링크를 커밋 하나로 옮기고, 옛 주소로 들어와도 옮긴 문서가 열립니다.
- 이름 바꾸기와 삭제는 오른쪽 위 더보기(⋯)에 있습니다.
- 오른쪽 위 저장 아이콘이 상태를 함께 보여 줍니다. 체크는 저장됨, 점은 저장 전, 도는 고리는 저장하는 중, 느낌표는 문제가 있다는 뜻입니다. 누르면 바로 저장합니다.
- 접속한 사람은 동그라미로 보입니다. 5명부터는 나머지를 +N으로 줄이고, 누르면 모두의 이름이 나옵니다.
- 문서를 삭제하고 되살립니다. **설정**의 **지운 문서**에 누가 언제 지웠는지 나오고, **되살리기**를 누르면 지우기 바로 전 내용으로 원래 폴더에 돌아옵니다. 옵시디언이나 Git에서 지운 문서도 나옵니다.
- 목록에서 Tab과 Shift Tab으로 항목의 단계를 바꿉니다. 키보드로 편집기 밖으로 나가려면 Esc를 누르고 바로 Tab을 누릅니다.
- 링크를 누르면 그 문서의 그 자리로 이동하고, `![[그림.png]]`는 그림으로 보입니다. 커서가 있는 줄의 링크는 ⌘나 Ctrl을 누른 채 누릅니다.
- `[[`를 치면 이을 문서의 후보가 나옵니다. 없는 이름이면 새 문서로 잇습니다. 본문 위의 단추로도 할 일, 링크, 그림을 넣고, 여러 줄을 고르고 **할 일 넣기**를 누르면 그 줄들이 할 일이 됩니다.
- 그림을 붙여 넣거나 끌어다 놓으면 저장소에 올리고 `![[그림.png]]`로 넣습니다. 한 장에 10MB까지입니다.
- 문서 이름과 내용을 검색합니다(⌘K 또는 Ctrl K). 띄어 쓴 낱말이 모두 든 문서를 찾고, 이름에 날짜가 있으면 최신 문서부터 보여 줍니다.
- Claude Code나 Codex 같은 에이전트가 MCP로 문서를 찾고, 읽고, 고칩니다. 고친 내용은 열려 있는 화면에 바로 보입니다.
- 문서 위에 마지막으로 고친 사람과 시각을 보여 줍니다. 옵시디언이나 Git에서 올린 커밋이면 커밋 작성자의 이름이 나옵니다.
- 편집을 멈추고 30초가 지나면 자동으로 커밋합니다. 그 전에 창을 닫아도 저장되고, ⌘S나 Ctrl S를 누르면 바로 저장합니다. 커밋 메시지에 편집한 사람의 이름을 남깁니다.
- 저장소에 올라온 다른 커밋을 15초마다 확인해 편집 중인 문서에 합칩니다.
- 저장소에 연결하지 못하면 본문과 목록에 까닭을 알리고, 연결되면 저절로 다시 엽니다. 이미 열어 본 문서는 그동안에도 고칠 수 있습니다.
- 웹과 저장소가 같은 낱말을 고치면 두 내용을 모두 남기고 화면에 알립니다.
- `[[링크]]`, `![[첨부]]`, 콜아웃 같은 옵시디언 문법을 원문 그대로 보존합니다.
- 표는 칸을 눌러 바로 고치고 줄과 열을 넣고 뺍니다. 콜아웃은 상자로, 문서 속성은 한 줄로 접어 보여 줍니다.

## 실행하기

Node.js 22.6 이상이 필요합니다. GitHub 계정은 없어도 됩니다.

1. `.dev.vars.example`을 `.dev.vars`로 복사하고 `ACCESS_KEY`를 정합니다.
2. 아래 명령을 실행하고 `http://localhost:8787`을 엽니다.

```bash
npm install
npm run dev
```

## 문서를 두는 곳

| | Vaultroom에 직접 (기본) | GitHub 저장소 |
| --- | --- | --- |
| 준비 | 없음 | `GITHUB_TOKEN`과 `GITHUB_REPO` |
| 원본이 있는 곳 | 내 Cloudflare 계정의 Durable Object | 내 GitHub 저장소 |
| 꺼내기 | **설정**의 **문서 꺼내기**에서 `git clone`이나 ZIP | GitHub에서 바로 |
| 밖에서 고친 글 합치기 | [컴퓨터를 연결](#옵시디언과-동기화)하고 push하면 합침 | 옵시디언이나 Git에서 push하면 합침 |

GitHub에 두려면 문서용 저장소를 이 코드 저장소와 따로 만듭니다. 조직 문서라면 비공개로 두세요. 막 만든 빈 저장소여도 됩니다. 처음 들어갈 때 숨김 파일 `.vaultroom`을 커밋해 브랜치를 만듭니다. 그 저장소 하나에만 접근하는 [세분화된 액세스 토큰](https://github.com/settings/personal-access-tokens/new)을 Contents 읽기와 쓰기 권한으로 만들어 `GITHUB_TOKEN`에 넣고, `GITHUB_REPO`에 `소유자/저장소`를 적습니다.

쓰던 사이트에서 `GITHUB_REPO`를 바꾸거나 지우면 문서, 구성원, 에이전트 토큰이 빈 사이트로 보입니다. 설정을 되돌리면 다시 나옵니다.

### GitHub에서 옮겨 오기

GitHub에 두던 문서를 기록까지 Vaultroom에 직접 두게 바꿀 수 있습니다. 구성원, 에이전트 토큰, 편집 중이던 글은 그대로입니다.

1. 관리자의 **설정** > **GitHub에서 옮겨 오기**에서 **기록 가져오기**를 누릅니다. 이때는 읽기만 하며, 사이트는 계속 GitHub에 저장합니다.
2. 옵시디언이나 Git에서 쓰던 글은 모두 GitHub에 push합니다.
3. `.prod.vars`에 `STORE=vaultroom`을 적고 `npm run deploy`를 실행합니다. 1번 뒤에 바뀐 글은 이때 마저 가져옵니다. `GITHUB_REPO`와 `GITHUB_TOKEN`은 지우지 마세요. 지우면 빈 사이트로 보입니다.
4. 옵시디언이나 Git을 쓰는 컴퓨터는 **내 컴퓨터와 동기화**에서 연결하고, 받은 폴더를 새로 만드는 대신 쓰던 폴더에서 `git remote set-url origin <주소>`를 실행합니다. 주소는 `git clone` 명령에 나온 것입니다. 기록이 같아 그대로 이어집니다.

옮긴 뒤에 쓴 글은 원래 GitHub 저장소로도 [자동 백업](#다른-git-저장소로-자동-백업)합니다(`main` 브랜치일 때). 이때부터 그 저장소에는 직접 push하지 마세요. 되돌리려면 **지금 백업**을 눌러 마지막 글까지 보낸 것을 확인하고, `STORE`를 지워 다시 배포합니다. 그 뒤 다시 옮길 때는 1번부터 합니다.

## 문서 꺼내기

문서를 Vaultroom에 직접 두면 관리자의 **설정**에 **문서 꺼내기**가 나옵니다. 접속 키로 들어왔으면 모두에게 보입니다.

- **ZIP 받기**는 지금 있는 모든 파일을 줍니다. 풀면 옵시디언에서 바로 열 수 있습니다.
- **git 명령 만들기**는 `git clone` 명령을 줍니다. 고친 기록과 지운 글까지 들어 있는 평범한 Git 저장소를 받으므로, 다른 Git 서비스에 그대로 올릴 수 있습니다. 명령에 든 열쇠는 24시간 뒤 끝납니다. 그 안에는 받은 폴더에서 `git pull`로 새 글을 이어 받습니다.

### 옵시디언과 동기화

관리자의 **설정** > **내 컴퓨터와 동기화**에서 컴퓨터 이름을 적고 **연결하기**를 누르면 `git clone` 명령이 나옵니다. 받은 폴더를 옵시디언에서 열고, 평소처럼 `git pull`과 `git push`를 하면 됩니다. 커뮤니티 플러그인 [Git](https://github.com/Vinzent03/obsidian-git)으로 저절로 하게 할 수도 있습니다.

- 올린 글은 열려 있는 화면에 곧 합쳐집니다. 웹에서 새 글을 썼으면 먼저 `git pull`을 해야 올릴 수 있어, 서로의 글을 덮어쓰지 않습니다.
- 명령에 든 열쇠로 모든 문서를 읽고 고칠 수 있고, 연결을 끊을 때까지 쓸 수 있습니다. 열쇠는 받은 폴더의 `.git/config`에 남습니다. 컴퓨터를 잃어버리면 같은 화면에서 **연결 끊기**를 누르세요. 만든 사람이 관리자에서 빠져도 끊깁니다.
- 아직 아무것도 쓰지 않은 사이트에는 쓰던 저장소를 기록까지 그대로 올릴 수 있습니다. 그 저장소에서 `git push --force <주소> main`을 실행합니다. 주소는 `git clone` 명령에 나온 것입니다.
- `main` 브랜치만 받고, 서브모듈은 받지 않습니다. Cloudflare의 한도 때문에 한 번에 100MB까지 올릴 수 있습니다(무료와 Pro 요금제). 20MB가 넘는 파일을 고쳐 올리려면 받은 폴더에서 `git config core.bigFileThreshold 20m`을 한 번 실행하세요.

### 다른 Git 저장소로 자동 백업

같은 화면의 **자동 백업**에 저장소 주소와 토큰을 넣으면, 글이 바뀌고 10분쯤 뒤에 바뀐 만큼 그 저장소의 `main`으로 보냅니다. GitHub, GitLab, Codeberg나 직접 운영하는 Git 서버처럼 https로 push를 받는 곳이면 됩니다.

- 새로 만든 빈 비공개 저장소를 쓰세요. 지운 글까지 모든 기록이 갑니다.
- 토큰에는 그 저장소에 쓰는 권한만 주세요. 토큰은 내 Cloudflare 계정의 Durable Object에 저장되고 화면에 다시 나오지 않습니다.
- 정해진 사용자 이름이 필요한 서비스는 주소에 함께 적습니다. 예: `https://사용자이름@git.example.com/팀/문서.git`
- 한 방향으로 보내기만 합니다. 그 저장소의 `main`에 다른 커밋이 있으면 덮어쓰지 않고 멈춘 뒤 까닭을 보여 줍니다.
- 실패하면 간격을 늘려 가며 다시 해 봅니다(길어도 6시간마다). 메일로 알리지는 않으니 가끔 **마지막 백업** 시각을 확인하세요.
- GitHub처럼 파일 하나의 크기를 100MB로 막는 곳이 있습니다.

`VAULT_FOLDER`로 한 폴더만 보여 주고 있어도 전체가 나옵니다. 문서와 함께 구성원 목록이나 에이전트 토큰이 나오지는 않습니다.

## 한 폴더만 보여 주기

저장소에 함께 볼 폴더와 아닌 폴더가 섞여 있으면 `VAULT_FOLDER`에 보여 줄 폴더를 적습니다. 웹에서는 그 폴더만 보이고 고칠 수 있습니다. 문서 이름을 바꾸면 폴더 밖의 문서에 있는 링크도 함께 고칩니다.

저장소 자체에 접근할 수 있는 사람과 에이전트는 여전히 모든 폴더를 봅니다.

## 그림을 둘 폴더

웹에서 올린 그림은 문서가 있는 폴더의 `attachments`에 들어갑니다. 바꾸려면 `ATTACHMENT_FOLDER`를 정합니다. 옵시디언의 첨부 파일 폴더 설정과 같게, `./그림`은 문서가 있는 폴더 아래, `회사/그림`은 볼트 맨 위부터입니다.

## 구글 계정으로 로그인하기

1. [Google Cloud 콘솔](https://console.cloud.google.com/auth/clients)에서 회사 조직 안에 프로젝트를 만들고, 대상(Audience)을 **내부**로 정합니다.
2. **웹 애플리케이션** 클라이언트를 만들고, 승인된 리디렉션 URI에 `http://localhost:8787/api/auth/callback`을 넣습니다. 배포한 뒤에는 그 주소의 `/api/auth/callback`도 추가합니다.
3. `.dev.vars`에 `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_DOMAIN`, `SESSION_SECRET`을 채웁니다.

회사 도메인이 없으면 대상을 **외부**로 정하고, `GOOGLE_DOMAIN` 대신 `GOOGLE_EMAILS`에 관리자의 Gmail 주소를 쉼표로 나눠 적습니다. 이 앱은 이름과 이메일만 요청하므로 구글의 **테스트 사용자**에 사람을 하나씩 등록하지 않아도 됩니다([구글 안내](https://support.google.com/cloud/answer/15549945)).

구글 로그인을 켜면 접속 키로는 들어올 수 없습니다. 들어올 수 있는 사람은 셋입니다.

| 누구 | 정하는 곳 | 구성원 관리 |
| --- | --- | --- |
| 관리자 | `GOOGLE_EMAILS` | 할 수 있음 |
| 회사 계정 | `GOOGLE_DOMAIN`의 Google Workspace가 관리하는 계정 모두 | 할 수 없음 |
| 추가한 구성원 | 사이트의 **구성원 관리** | 할 수 없음 |

관리자는 왼쪽 아래 **설정**의 **구성원 관리**에서 다시 배포하지 않고 사람을 추가하고 뺍니다. 빼면 열어 둔 화면이 바로 끊기고, 그 사람이 만든 에이전트 토큰도 없어집니다. 관리자를 바꾸려면 `GOOGLE_EMAILS`를 고치고 다시 배포합니다.

로그인은 7일 동안 유지되므로, 회사에서 Workspace 계정을 막아도 그 전에 로그인한 화면은 최대 7일 동안 쓸 수 있습니다. 바로 막으려면 `SESSION_SECRET`을 바꾸고 다시 배포합니다.

## 에이전트 연결하기

왼쪽 아래 **설정**의 **에이전트 연결**에서 토큰을 만들면 Claude Code와 Codex에 넣을 설정이 복사 버튼과 함께 나옵니다. 다른 MCP 클라이언트는 주소 `/mcp`와 헤더 `Authorization: Bearer 토큰`을 쓰면 됩니다.

클라우드에서 도는 Claude Code는 저장소의 `.mcp.json`을 읽습니다. 파일에는 주소만 적습니다.

```json
{
  "mcpServers": {
    "vaultroom": {
      "type": "http",
      "url": "https://배포한_주소/mcp"
    }
  }
}
```

토큰은 클라우드 환경 설정의 **Network secrets**(또는 **API credentials**)에 넣습니다. 호스트는 `배포한_주소`, 헤더는 `Authorization`, 값은 `Bearer 토큰`입니다. 요청이 나갈 때 헤더가 붙으므로 에이전트는 토큰을 볼 수 없습니다. 설정을 바꾼 뒤에는 새 세션을 시작하세요.

클라우드 에이전트가 접속하려면 앱을 배포해야 합니다. `localhost` 주소는 같은 컴퓨터의 에이전트만 쓸 수 있습니다. 에이전트는 문서를 지울 수 없고, 고친 커밋에는 에이전트 이름과 토큰을 만든 사람의 이름이 남습니다.

## 배포하기

Cloudflare 계정이 필요합니다. 무료 요금제로 시작할 수 있지만, 하루 한도를 넘으면 한국 시간 오전 9시(UTC 0시)까지 접속이 안 될 수 있습니다. 여러 명이 매일 쓴다면 월 5달러부터인 [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/)를 권합니다.

1. `npx wrangler login`으로 Cloudflare에 로그인합니다.
2. `cp .prod.vars.example .prod.vars`로 배포용 설정을 만들고 채웁니다. 문서를 GitHub에 두려면 토큰을 로컬용과 따로 새로 만드세요.
3. `npm run deploy`를 실행합니다. 끝나면 `https://vaultroom.계정이름.workers.dev` 꼴의 주소가 나옵니다.
4. 구글 클라이언트의 승인된 리디렉션 URI에 `그 주소/api/auth/callback`을 추가합니다.

설정을 바꾸거나 새 버전을 받으면 `npm run deploy`를 다시 실행합니다. 내리려면 `npx wrangler delete`를 실행합니다. 이때 Cloudflare에 있던 편집 상태, 에이전트 토큰, 추가한 구성원은 지워집니다. **문서를 Vaultroom에 직접 두었으면 문서도 함께 지워지니 먼저 [문서 꺼내기](#문서-꺼내기)로 받아 두세요.** GitHub에 둔 문서는 그대로 남습니다.

## 옵시디언 볼트 옮기기

옵시디언 플러그인이 볼트의 문서와 첨부 파일을 Vaultroom으로 복사합니다. 볼트의 파일은 바뀌지 않습니다.

1. 옵시디언의 커뮤니티 플러그인에서 Vaultroom을 찾아 설치하고 켭니다. 목록에 나오지 않으면 직접 넣습니다. [최신 릴리스](https://github.com/Ustay-coder/vaultroom/releases/latest)에서 `main.js`, `manifest.json`, `styles.css`를 내려받아 볼트의 `.obsidian/plugins/vaultroom`에 넣은 뒤, 옵시디언의 커뮤니티 플러그인 설정에서 Vaultroom을 켭니다.
2. Vaultroom의 **설정**에서 **옵시디언에서 가져오기**를 누르고 **옵시디언 열기**를 누릅니다. 구글 로그인을 쓰면 관리자에게만 보입니다.
3. 옵시디언에 나온 창에서 보낼 곳과 파일 수를 확인하고 **옮기기**를 누릅니다.

- 도중에 멈추면 다시 옮길 때 남은 파일만 보냅니다. 다 보내기 전에는 웹에 아무것도 나오지 않습니다.
- 다시 옮기면 옵시디언에서 바뀐 파일만 넣습니다. 웹에서도 고친 글은 덮어쓰지 않고 `이름 (옵시디언).md`로 따로 넣습니다. 웹에서 지웠거나 이름을 바꾼 글은 넣지 않습니다.
- 저절로 동기화하지는 않습니다. 옮긴 뒤에는 Vaultroom에서 쓰세요. 문서를 GitHub에 두는 사이트면 볼트를 그 저장소와 Git으로 동기화해도 됩니다.
- 숨김 폴더(`.obsidian` 등)와 90MB가 넘는 파일은 옮기지 않습니다. 1MB가 넘거나 UTF-8이 아닌 문서는 옮기지만 웹에서 열 수 없습니다.
- 플러그인은 연결한 Vaultroom에만 파일을 보냅니다. 연결 권한은 24시간 뒤 끝나고 디스크에 저장하지 않습니다.

### Obsidian plugin (English)

The plugin copies your vault to a [Vaultroom](https://github.com/Ustay-coder/vaultroom) site that you or your team host. It is a one-time copy that you can repeat, not a continuous sync. The plugin's interface is in Korean.

To use it, open your Vaultroom site, choose **설정** (Settings), then **옵시디언에서 가져오기** (Import from Obsidian), and confirm in the window that opens in Obsidian.

- **Account:** you need access to a Vaultroom site. If the site uses Google sign-in, you must be an administrator of it.
- **Network use:** after you press **옮기기** (Move), the plugin sends your notes and attachments to the Vaultroom site shown in that window, which stores them itself or in the site's GitHub repository. It contacts no other service and collects no telemetry.
- **Files:** the plugin never changes your notes. It skips hidden folders, except that it reads `.git/config` in the vault to warn you if the vault already syncs with GitHub. It stores a random vault ID and the last site address in its own settings.

### 이미 GitHub와 동기화하는 볼트

볼트를 이미 GitHub 저장소로 동기화하고 있다면 변환할 것이 없습니다. 연결하기 전에 볼트가 있는 컴퓨터마다 점검을 실행하세요.

```bash
git -C ~/Documents/볼트 fetch
npm run check-vault -- ~/Documents/볼트
```

push하지 않은 글, 이름이 겹치는 파일, 웹에서 열 수 없는 문서, 깨진 링크를 알려 줍니다. 점검은 파일을 읽기만 합니다. 폴더는 옵시디언에서 여는 볼트의 맨 위 폴더를 적습니다. 문서 이름 없이 개수만 보려면 끝에 `--counts`를 붙입니다. 정리가 끝나면 `.dev.vars`의 `GITHUB_REPO`와 `GITHUB_BRANCH`를 그 저장소로 바꿉니다.

## 동작 방식

| 파일 | 역할 |
| --- | --- |
| `src/client` | CodeMirror 편집기. 원문을 바꾸지 않고 화면에서만 서식을 입힙니다. |
| `src/worker/room.ts` | 문서마다 하나씩 생기는 편집 서버(Cloudflare Durable Object). Yjs로 입력을 합칩니다. |
| `src/worker/sync.ts` | 편집 중인 문서와 저장소를 맞춥니다. 중간에 꺼져도 다시 실행하면 이어집니다. |
| `src/worker/vault.ts` | 문서 목록, 만들기, 이름 바꾸기를 맡습니다. 이름이 바뀌어도 같은 편집 서버로 연결합니다. |
| `src/worker/store.ts` | 문서 원본을 두는 곳의 공통 규격입니다. 어느 저장소를 쓸지는 `site.ts`에서 정합니다. |
| `src/worker/github.ts` | GitHub에서 문서 하나를 읽고 저장합니다. |
| `src/worker/repo.ts` | GitHub에서 파일 목록을 읽고, 이동과 링크 수정을 커밋 하나로 올립니다. 지운 문서를 기록에서 찾아 되살립니다. |
| `src/worker/commits.ts` | 이름 바꾸기, 삭제, 되살리기를 커밋으로 만듭니다. 두 저장 방식이 함께 씁니다. |
| `src/worker/own.ts` | 문서를 Vaultroom에 직접 둘 때 읽고 저장합니다. |
| `src/worker/gitstore.ts`, `objects.ts` | 문서와 기록을 Git 형식으로 보관하는 Durable Object입니다. |
| `src/worker/export.ts` | `git clone`과 ZIP으로 꺼내는 요청에 답합니다. |
| `src/worker/receive.ts` | 밖에서 `git push`로 올린 글을 확인합니다. |
| `src/worker/move.ts` | GitHub에 두던 문서를 기록까지 옮겨 옵니다. |
| `src/worker/backup.ts` | 바뀐 글을 다른 Git 저장소로 push합니다. |
| `src/worker/mcp.ts` | 에이전트가 쓰는 MCP 서버입니다. 사람과 같은 편집 서버를 거쳐 문서를 고칩니다. |
| `src/worker/search.ts` | 문서 내용을 Durable Object의 SQLite에 두고 검색합니다. 바뀐 문서만 다시 읽습니다. |
| `src/plugin/` | 옵시디언 플러그인입니다. 볼트를 읽어 Git 묶음으로 나눠 보냅니다. |
| `src/worker/import.ts` | 옵시디언 플러그인이 보낸 볼트를 받아 저장소에 넘깁니다. 플러그인은 임시 브랜치에만 쓸 수 있습니다. |
| `src/worker/google.ts` | 구글 계정 로그인을 처리합니다. |
| `src/worker/members.ts` | 들어올 수 있는 사람을 정합니다. 요청마다 확인합니다. |
| `src/shared/links.ts` | 링크가 가리키는 파일을 찾고, 이름이 바뀌면 링크를 고칩니다. |
| `src/shared/importing.ts` | 볼트를 다시 옮길 때 어느 쪽이 고쳤는지 가립니다. 웹의 글은 덮어쓰지 않습니다. |
| `src/shared/pack.ts` | 파일을 Git이 받는 묶음으로 만듭니다. |
| `src/shared/merge.ts` | 저장소에서 바뀐 자리만 찾아 편집 중인 문서에 넣습니다. 같은 곳을 고쳤으면 두 글을 줄로 나눕니다. |
| `src/shared/rejoin.ts` | 끊겼던 화면과 서버의 문서를 같은 방법으로 맞춥니다. |

## 알아 둘 제한

- 문서를 Vaultroom에 직접 두면 저장할 때마다 그 문서의 압축본이 하나씩 쌓입니다. Cloudflare의 한도는 무료 요금제가 1GB, 유료가 10GB입니다. 중요한 문서라면 [자동 백업](#다른-git-저장소로-자동-백업)을 켜 두세요.
- ZIP 하나에는 파일 65,535개, 4GB까지 담습니다. 넘으면 `git clone`을 쓰세요. 일부 기록만 받는 `--depth`는 쓸 수 없습니다.
- 접속 키로 들어온 사람의 이름은 각자 입력한 값이라 신원을 보장하지 않습니다. 여럿이 쓸 때는 구글 로그인을 켜세요.
- 들어온 사람은 보여 주는 폴더의 모든 문서를 보고 고칠 수 있습니다. 사람마다 권한을 나눌 수 없습니다.
- 이름을 바꿀 때 마크다운 문서의 링크만 고칩니다. 캔버스와 Dataview 질의에 적은 경로는 직접 고쳐야 합니다.
- `VAULT_FOLDER`에 적은 맨 위 폴더의 이름은 웹에서 바꿀 수 없습니다.
- 옵시디언이나 Git에서 파일 이름을 바꾸면, 웹에서 열려 있던 화면에는 문서가 삭제된 것으로 보입니다.
- **지운 문서**는 최근 커밋 800개에서 찾습니다. 옵시디언이나 Git에서 올린 커밋은 한 번에 30개까지만 살펴봅니다. 같은 이름의 문서가 이미 있으면 나오지 않으니, 그 문서의 이름을 바꾸고 다시 여세요.
- 인터넷이 끊긴 채 쓴 글은 쓰던 브라우저에 보관합니다. 창을 닫거나 새로고침해도, 연결된 뒤 같은 브라우저에서 같은 이름으로 그 문서를 열면 보냅니다. 다른 문서를 열면 보내지 못한 글이 있다고 알립니다. 보내기 전에 브라우저의 사이트 데이터를 지우면 함께 사라지고, 시크릿 창에서는 창을 닫으면 사라집니다. 끊긴 동안에는 사이트를 새로 열 수 없습니다.
- 검색은 저장소에 커밋된 내용을 찾습니다. 방금 쓴 글은 저장되고 10초쯤 지나야 나옵니다.
- 올린 그림은 바로 커밋됩니다. 문서에서 링크를 지워도 그림 파일은 저장소에 남습니다.
- 에이전트 토큰은 기한이 없습니다. 쓰지 않거나 만든 사람이 떠나면 **에이전트 연결**에서 끊으세요. 로그인한 사람은 누구나 끊을 수 있습니다.
- 1MB가 넘는 문서와 UTF-8이 아닌 문서는 열 수 없습니다.
- CRLF와 LF가 섞인 문서는 저장할 때 줄바꿈이 CRLF로 통일됩니다.

## 시험

```bash
npx playwright install chromium
npm run check
```

실제 런타임(workerd)에 앱을 띄우고 브라우저 두 개와 가짜 GitHub 서버로 동시 편집, 충돌, 삭제, 장애, 강제 종료를 확인합니다.

## 라이선스

MIT
