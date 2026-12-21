# OnlineVideoDownloader

[English](./README.md) · **Português (BR)**

Um **downloader de vídeo e áudio** minimalista e sem anúncios (MP4 / MP3) com suporte a **YouTube, Instagram, TikTok, X/Twitter, Reddit, Vimeo e SoundCloud** — instalável como **PWA**, com **recorte de trecho opcional** e **capa / tags ID3 embutidas no MP3**.

Este é um projeto open-source no modelo **Bring Your Own Backend (BYOB)**: a interface web pública **não armazena segredos, endpoints nem servidor compartilhado**. Cada pessoa conecta seu próprio backend privado na AWS (~**US\$ 0,05/mês**) via Terraform — ou roda localmente no Docker por **US\$ 0**.

---

<a id="get-your-own-token"></a>
## Como obter seu próprio token

Você tem duas opções para conectar o app:

### Opção 1 — Seu próprio backend privado na AWS (~US\$ 0,05/mês)

**Pré-requisitos:** `terraform >= 1.6`, `aws` CLI autenticado (`aws sts get-caller-identity`) e Docker em execução.

1. **Clone este repositório:**
   ```bash
   git clone https://github.com/NikolasTrapp/OnlineVideoDownloader.git
   cd OnlineVideoDownloader
   ```

2. **Configure `infra/terraform.tfvars`:**
   ```bash
   cp infra/terraform.tfvars.example infra/terraform.tfvars
   ```
   Edite `infra/terraform.tfvars`:
   - `allowed_origins`: apenas esquema + domínio em minúsculas (**sem barra final e sem o nome do repositório**).
     - Vai usar a UI já hospedada? Use `["https://nikolastrapp.github.io"]`
     - Vai hospedar seu próprio fork no GitHub Pages? Use `["https://<seu-usuario>.github.io"]`
   - `alert_email`: e-mail opcional para um alerta do AWS Budgets de **US\$ 1,00/mês**.

3. **Suba tudo com Terraform:**
   ```bash
   make tf-init
   make tf-apply
   ```
   Esse comando faz build da imagem Docker `arm64` (`yt-dlp` + `deno` + `ffmpeg`) e cria bucket S3 privado, repositório ECR, Lambda, API Gateway (`AWS_IAM` + CORS), usuário IAM de menor privilégio e alerta de orçamento.

4. **Exiba seu código de configuração:**
   ```bash
   make tf-output-config
   ```

5. **Conecte no navegador (PC ou celular):**
   - Abra o site → clique em **Configurar** → cole o código base64 em **Atalho: colar código de configuração** → **Aplicar código** → escolha **Só nesta sessão** (padrão, limpo ao fechar a aba) ou **Cofre criptografado** (criptografado com PBKDF2 + AES-GCM no `localStorage` via senha) → **Salvar**.
   - Nota: no GitHub Pages, todos os sites de um mesmo usuário compartilham a origem `*.github.io`. Para maior isolamento em forks, use **Só nesta sessão**, **Cofre criptografado** ou um domínio próprio.

---

### Opção 2 — Rodar localmente no Docker (US\$ 0, sem AWS)

```bash
make local-up
```

Ou defina seu próprio token:

```bash
LOCAL_API_TOKEN="meu-token-dev" make local-up
```

O servidor exibe `LOCAL_API_TOKEN=...` ao iniciar (e rejeita requisições sem `X-Local-Token` ou com `Origin: null`).
Abra a interface web (ex.: `python3 -m http.server 3000 -d frontend`), clique em **Configurar** → **Usar local (:8080)**, cole o token e clique em **Salvar**.
Usar seu IP residencial também evita a maioria dos bloqueios de datacenter do YouTube/Instagram.

---

## Opcional: cookies para YouTube / Instagram na AWS

IPs de datacenters da AWS às vezes recebem *"Sign in to confirm you're not a bot"* ou tela de login.

1. Use uma **conta secundária/descartável** (nunca sua conta principal).
2. Exporte os cookies no formato Netscape para `cookies.txt`.
3. Envie para o seu bucket S3 privado (a Lambda lê `config/cookies.txt` automaticamente — sem redeploy):
   ```bash
   make upload-cookies COOKIES_FILE="$HOME/Downloads/cookies.txt"
   ```

---

## Visão geral de segurança e custo

- **Zero segredos no Git:** nada específico da sua conta é versionado ou publicado no GitHub Pages.
- **Autenticação IAM SigV4:** o API Gateway exige `AWS_IAM` em `POST /jobs` e `GET /jobs/{id}`; qualquer tráfego não autenticado recebe `403` antes de acordar a Lambda.
- **Menor privilégio:** a chave IAM gerada pode chamar **apenas** `execute-api:Invoke` nessas 2 rotas.
- **Proteção de credenciais no navegador:** padrão `sessionStorage` (**Só nesta sessão**) com opção de **cofre criptografado (PBKDF2 + AES-GCM)** para salvar no dispositivo (nunca em texto puro no `localStorage`).
- **Padrões endurecidos:** política S3 exigindo TLS + AES256 + expiração em 24h, allowlist estrita de domínios + bloqueio de IPs privados em DNS/redirects (anti-SSRF), validação exata de `s3Host` no link de download, servidor local autenticado (`X-Local-Token`, sem `Origin: null`, limite/TTL de jobs), timeout geral `JOB_TIMEOUT`, `maximum_retry_attempts = 0` na Lambda assíncrona, throttling (`2 req/s`), logs CloudWatch por 7 dias, dependências Python fixadas e checksums SHA-256 para Deno e FFmpeg, GitHub Actions fixadas por SHA de commit, testes no CI + health check + rollback automático (ECR mantém 2 imagens) e licença MIT (`LICENSE`).
- **Custo mensal estimado (uso pessoal esporádico):**
  - GitHub Pages, Lambda (Always Free) e tráfego de saída (< 100 GB): **US\$ 0,00**
  - API Gateway (< 1 mil requisições): **< US\$ 0,01**
  - Amazon ECR (1 imagem) + S3 (arquivos temporários de 24h): **~US\$ 0,05**

---

## Hospedando seu próprio fork no GitHub Pages

1. Faça um fork deste repositório no GitHub.
2. Vá em **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Faça push na branch `main` (`.github/workflows/pages.yml` publica apenas `./frontend`).

---

## Manutenção

- **Atualização semanal automática do `yt-dlp` (AWS OIDC, zero chaves fixas):**
  1. Defina `github_repo = "<seu-usuario>/<seu-repo>"` em `infra/terraform.tfvars` e rode `make tf-apply`.
  2. No GitHub, em **Settings → Secrets and variables → Actions → Variables**, adicione:
     - `AWS_UPDATER_ROLE_ARN` = saída de `terraform -chdir=infra output -raw github_updater_role_arn`
     - `AWS_REGION` = sua região AWS (ex.: `sa-east-1`)
  O workflow `.github/workflows/update-ytdlp.yml` roda toda segunda-feira (ou manualmente pela aba **Actions**).
- **Atualizar `yt-dlp` manualmente:**
  ```bash
  terraform -chdir=infra taint terraform_data.docker_build_push
  make tf-apply
  ```
- **Rotacionar seu token / chave IAM:**
  ```bash
  terraform -chdir=infra taint aws_iam_access_key.client
  make tf-apply
  ```
- **Destruir tudo (custo US\$ 0):**
  ```bash
  make tf-destroy
  ```

---

## Estrutura

```text
├── frontend/             # HTML/CSS/módulos ES (js/) + WebCrypto SigV4 + locales/ (en, pt-BR)
├── backend/              # Python + yt-dlp[default] + Deno + FFmpeg (Lambda e servidor local)
├── infra/                # Terraform IaC (S3, ECR, Lambda, API Gateway, IAM, Budget)
├── .github/workflows/    # Deploy no Pages e updater semanal testado com rollback (SHAs fixados)
├── LICENSE               # Licença MIT
└── Makefile
```
