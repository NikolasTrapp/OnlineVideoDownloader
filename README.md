# OnlineVideoDownloader

Downloader pessoal e minimalista para **YouTube** e **Instagram** (MP4 ou MP3), **zero anúncios**, desenhado como monorepo seguro para rodar o frontend em **GitHub Pages (repositório público)** e o backend serverless na **AWS via Terraform**.

---

## Por que este repositório público é seguro?

O código publicado no GitHub Pages não contém **nenhum segredo, endpoint da AWS, Account ID, nome de bucket ou token**.

1. **Zero secrets no repo (BYOB):** toda a configuração fica apenas no `localStorage` do seu navegador/celular.
2. **Autenticação forte com `AWS_IAM` (SigV4):** o API Gateway HTTP API (`apigatewayv2`) trata preflight CORS (`OPTIONS`) nativamente e exige assinatura criptográfica SigV4 em `POST /jobs` e `GET /jobs/{id}`. Qualquer acesso sem chave válida é rejeitado com `403` **antes** de executar a Lambda (sem custo de compute, S3 ou logs).
3. **Menor privilégio:** o Terraform cria um usuário IAM dedicado cuja única permissão em toda a sua conta AWS é `execute-api:Invoke` exclusivamente nessas 2 rotas.
4. **Proteção contra ataque de custo e abuso:**
   - Throttling no stage do API Gateway (`2 req/s`, burst `4`).
   - Alerta mensal no AWS Budgets (US\$ 1,00) quando `alert_email` está preenchido.
   - Allowlist estrita de domínios (anti-SSRF), limite de tamanho (400 MB) e duração (2 h), bloqueio de lives.
   - Lifecycle no S3 apagando vídeos e jobs após **1 dia**, logs CloudWatch com retenção de **7 dias**, ECR mantendo apenas a **última imagem**.
5. **Fluxo assíncrono:** `POST /jobs` responde `202` imediatamente e a Lambda processa em background salvando no S3 privado. O frontend faz polling em `GET /jobs/{id}` e recebe um link temporário (Presigned URL, válido por 10 min).

---

## Custo estimado (uso pessoal esporádico)

| Serviço | Custo mensal estimado |
| :--- | :--- |
| GitHub Pages | US\$ 0,00 |
| AWS Lambda (Always Free: 400.000 GB-s/mês) | US\$ 0,00 |
| API Gateway HTTP API (~750 reqs/mês) | < US\$ 0,01 |
| Data Transfer Out (até 100 GB/mês grátis) | US\$ 0,00 |
| Amazon ECR (1 imagem Docker enxuta) | ~US\$ 0,04 |
| Amazon S3 (arquivos expirados em 24h) | ~US\$ 0,01 |
| **Total** | **~US\$ 0,05/mês** |

---

## Estrutura do Monorepo

```text
OnlineVideoDownloader/
├── frontend/               # HTML/CSS/JS puro + SigV4 via WebCrypto (GitHub Pages)
│   └── tests/              # Teste determinístico de assinatura SigV4 (Node.js)
├── backend/                # yt-dlp + ffmpeg (Lambda Docker + servidor local)
│   └── tests/              # Testes unitários de validação e fluxo da Lambda
├── infra/                  # Terraform 100% IaC (S3, ECR, Lambda, API Gateway, IAM, Budget)
├── .github/workflows/
│   └── pages.yml           # Publica apenas ./frontend no GitHub Pages
└── Makefile
```

---

## 1. Testar localmente (sem AWS)

Você pode rodar tudo no Docker usando seu IP residencial (ideal para testar YouTube/Instagram sem custo):

```bash
make test
make local-up
```

Abra `frontend/index.html` no navegador (ou sirva `frontend/` com `python3 -m http.server 3000 -d frontend`), clique em **Configurar** → **Usar local (:8080)**.

---

## 2. Subir na AWS com Terraform

Pré-requisitos: `terraform >= 1.6`, `aws` CLI autenticado (`aws sts get-caller-identity`) e `docker` rodando.

```bash
cp infra/terraform.tfvars.example infra/terraform.tfvars
# Edite infra/terraform.tfvars com seu domínio GitHub Pages (SEM /nome-do-repo!) e seu e-mail.

make tf-init
make tf-apply
```

O `terraform apply` cuida de tudo automaticamente: cria o bucket S3 privado, o repositório ECR, faz build/push da imagem Docker (`arm64` com `yt-dlp`, `ffmpeg` e `nodejs`), cria a Lambda, API Gateway com `AWS_IAM` + CORS, usuário IAM de menor privilégio e o alerta de orçamento.

---

## 3. Publicar e conectar o frontend (GitHub Pages)

1. No repositório do GitHub, vá em **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Faça push na branch `main` (o workflow `.github/workflows/pages.yml` publica apenas `./frontend`).
3. Gere seu código único de conexão no terminal:
   ```bash
   make tf-output-config
   ```
4. Abra seu site no GitHub Pages → clique em **Configurar** → cole o código em **Atalho: colar código de configuração** → **Aplicar código** → **Salvar**.

Repita o passo 4 no celular se quiser usar por lá.

> **Atenção:** nunca envie esse código, `terraform.tfvars` ou `terraform.tfstate` para o repositório (o `.gitignore` já bloqueia os arquivos do Terraform e `cookies.txt`).

---

## 4. Se YouTube/Instagram bloquearem o IP da AWS (`cookies.txt`)

IPs de datacenters da AWS às vezes recebem *"Sign in to confirm you're not a bot"* ou exigência de login no Instagram.

1. Use **uma conta secundária/descartável** (nunca sua conta principal).
2. Exporte os cookies no formato Netscape (`cookies.txt`).
3. Envie para o bucket S3 privado (o backend já lê `config/cookies.txt` automaticamente se existir):
   ```bash
   make upload-cookies COOKIES_FILE=cookies.txt
   ```

---

## 5. Manutenção e desligamento

- **Atualizar `yt-dlp`:** o `backend/requirements.txt` não trava a versão. Para atualizar, rode `terraform -chdir=infra taint terraform_data.docker_build_push && make tf-apply`.
- **Rotacionar chave IAM:** rode `terraform -chdir=infra taint aws_iam_access_key.client && make tf-apply` e atualize o código no navegador.
- **Desligar tudo e zerar custos:**
  ```bash
  make tf-destroy
  ```
