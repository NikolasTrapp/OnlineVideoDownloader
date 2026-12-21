# OnlineVideoDownloader

**English** · [Português (BR)](./README.pt-BR.md)

A minimal, ad-free **video & audio downloader** (MP4 / MP3) supporting **YouTube, Instagram, TikTok, X/Twitter, Reddit, Vimeo, and SoundCloud** — installable as a **PWA** with optional **clip trimming** and embedded **MP3 cover art / ID3 tags**.

This is a **Bring Your Own Backend (BYOB)** open-source project: the public web UI holds **no secrets, no endpoints, and no shared server**. Everyone plugs in their own private AWS backend (~**$0.05/month**) via Terraform — or runs it locally with Docker for **$0**.

---

## Get your own token

You have two ways to connect the app:

### Option 1 — Your own private AWS backend (~$0.05/month)

**Prerequisites:** `terraform >= 1.6`, `aws` CLI authenticated (`aws sts get-caller-identity`), and Docker running.

1. **Clone this repository:**
   ```bash
   git clone https://github.com/NikolasTrapp/OnlineVideoDownloader.git
   cd OnlineVideoDownloader
   ```

2. **Configure `infra/terraform.tfvars`:**
   ```bash
   cp infra/terraform.tfvars.example infra/terraform.tfvars
   ```
   Edit `infra/terraform.tfvars`:
   - `allowed_origins`: lowercase scheme + host only (**no trailing slash, no repo path**).
     - Using the hosted UI? Set `["https://nikolastrapp.github.io"]`
     - Hosting your own fork on GitHub Pages? Set `["https://<your-username>.github.io"]`
   - `alert_email`: optional email for a **$1.00/month** AWS Budgets alert.

3. **Deploy everything with Terraform:**
   ```bash
   make tf-init
   make tf-apply
   ```
   This builds the `arm64` Docker image (`yt-dlp` + `deno` + `ffmpeg`) and creates the private S3 bucket, ECR repo, Lambda, API Gateway (`AWS_IAM` + CORS), least-privilege IAM user, and budget alert.

4. **Print your config token:**
   ```bash
   make tf-output-config
   ```

5. **Connect in the browser (desktop or phone):**
   - Open the site → click **Configure** → paste the base64 code into **Shortcut: paste config code** → **Apply code** → choose **Session only** (default, cleared when tab closes) or **Encrypted vault** (PBKDF2 + AES-GCM encrypted in `localStorage` with your passphrase) → **Save**.
   - Note: on GitHub Pages, all project sites under one username share the `*.github.io` origin. For stronger isolation on a fork, use **Session only**, **Encrypted vault**, or a custom domain.

---

### Option 2 — Run locally with Docker ($0, no AWS needed)

```bash
make local-up
```

Or specify your own token:

```bash
LOCAL_API_TOKEN="my-dev-token" make local-up
```

The server prints `LOCAL_API_TOKEN=...` on startup (and rejects requests without `X-Local-Token` or from `Origin: null`).
Open the web UI (e.g. `python3 -m http.server 3000 -d frontend`), click **Configure** → **Use local (:8080)**, paste the token, and click **Save**.
Using your residential IP also avoids most YouTube/Instagram datacenter blocks.

---

## Optional: cookies for YouTube / Instagram on AWS

AWS datacenter IPs sometimes hit *"Sign in to confirm you're not a bot"* or login walls.

1. Use a **disposable/secondary account** (never your main account).
2. Export Netscape-format cookies to `cookies.txt`.
3. Upload them to your private S3 bucket (the Lambda reads `config/cookies.txt` automatically — no redeploy needed):
   ```bash
   make upload-cookies COOKIES_FILE="$HOME/Downloads/cookies.txt"
   ```

---

## Security & Cost Overview

- **Zero secrets in Git:** nothing account-specific is committed or published to GitHub Pages.
- **IAM SigV4 auth:** API Gateway enforces `AWS_IAM` on `POST /jobs` and `GET /jobs/{id}`; unauthenticated traffic is rejected with `403` before Lambda runs.
- **Least privilege:** the generated IAM key can **only** call `execute-api:Invoke` on those 2 routes.
- **Browser credential protection:** defaults to `sessionStorage` (**Session only**) with an optional **PBKDF2 + AES-GCM encrypted vault** for persistent device storage (never plaintext in `localStorage`).
- **Hardened defaults:** S3 TLS-only policy + AES256 + 24h auto-expiry, strict URL allowlist + DNS/redirect private-IP blocking (anti-SSRF), exact `s3Host` download URL validation, authenticated local dev server (`X-Local-Token`, no `Origin: null`, job TTL/size cap), overall `JOB_TIMEOUT` handling, `maximum_retry_attempts = 0` on async Lambda, API throttling (`2 req/s`), 7-day CloudWatch log retention, pinned Python deps & Deno/FFmpeg SHA-256 checksums, commit-SHA-pinned GitHub Actions, pre-deploy CI tests + Lambda health check + automatic rollback (ECR keeps 2 images), and MIT `LICENSE`.
- **Estimated monthly cost (occasional personal use):**
  - GitHub Pages, Lambda (Always Free), and egress (< 100 GB): **$0.00**
  - API Gateway (< 1k reqs): **< $0.01**
  - Amazon ECR (1 image) + S3 (24h temp files): **~$0.05**

---

## Hosting your own fork on GitHub Pages

1. Fork this repo on GitHub.
2. Go to **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Push to `main` (`.github/workflows/pages.yml` deploys only `./frontend`).

---

## Maintenance

- **Automatic weekly `yt-dlp` updates (AWS OIDC, zero static keys):**
  1. Set `github_repo = "<your-user>/<your-repo>"` in `infra/terraform.tfvars` and run `make tf-apply`.
  2. In GitHub **Settings → Secrets and variables → Actions → Variables**, add:
     - `AWS_UPDATER_ROLE_ARN` = output of `terraform -chdir=infra output -raw github_updater_role_arn`
     - `AWS_REGION` = your AWS region (e.g. `sa-east-1`)
  The workflow `.github/workflows/update-ytdlp.yml` runs every Monday (or manually via **Actions**).
- **Manual `yt-dlp` update:**
  ```bash
  terraform -chdir=infra taint terraform_data.docker_build_push
  make tf-apply
  ```
- **Rotate your token / IAM key:**
  ```bash
  terraform -chdir=infra taint aws_iam_access_key.client
  make tf-apply
  ```
- **Destroy everything ($0 ongoing cost):**
  ```bash
  make tf-destroy
  ```

---

## Structure

```text
├── frontend/             # Static HTML/CSS/ES modules (js/) + WebCrypto SigV4 + locales/ (en, pt-BR)
├── backend/              # Python + yt-dlp[default] + Deno + FFmpeg (Lambda & local server)
├── infra/                # Terraform IaC (S3, ECR, Lambda, API Gateway, IAM, Budget)
├── .github/workflows/    # SHA-pinned Pages deploy & tested weekly yt-dlp updater with rollback
├── LICENSE               # MIT License
└── Makefile
```
