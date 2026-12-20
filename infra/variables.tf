variable "aws_region" {
  description = "Região da AWS onde a stack será criada (ex: us-east-1)."
  type        = string
  default     = "sa-east-1"
}

variable "project_name" {
  description = "Prefixo usado para nomear os recursos na AWS."
  type        = string
  default     = "online-video-downloader"
}

variable "allowed_origins" {
  description = <<-EOT
    Lista de origens permitidas no CORS do API Gateway.
    IMPORTANTE: informe apenas esquema + domínio (SEM barra final e SEM /nome-do-repo).
    Exemplo: ["https://seu-usuario.github.io"]
  EOT
  type        = list(string)
}

variable "alert_email" {
  description = "E-mail para alerta mensal de orçamento (US$ 1,00). Deixe vazio para não criar o budget."
  type        = string
  default     = ""
}

variable "architecture" {
  description = "Arquitetura da imagem Docker da Lambda (arm64 é mais barata e rápida)."
  type        = string
  default     = "arm64"

  validation {
    condition     = contains(["arm64", "x86_64"], var.architecture)
    error_message = "architecture deve ser 'arm64' ou 'x86_64'."
  }
}

variable "lambda_memory_mb" {
  description = "Memória da Lambda em MB (mais memória = mais CPU para ffmpeg)."
  type        = number
  default     = 2048
}

variable "lambda_ephemeral_storage_mb" {
  description = "Espaço temporário (/tmp) da Lambda em MB."
  type        = number
  default     = 2048
}

variable "lambda_timeout" {
  description = "Timeout da Lambda em segundos (máximo 900)."
  type        = number
  default     = 300
}

variable "lambda_reserved_concurrency" {
  description = "Concorrência reservada da Lambda (-1 desativa para evitar erro em contas AWS novas com cota baixa)."
  type        = number
  default     = -1
}

variable "max_filesize_mb" {
  description = "Tamanho máximo permitido por arquivo baixado (MB)."
  type        = number
  default     = 400
}

variable "max_duration_sec" {
  description = "Duração máxima permitida por vídeo (segundos)."
  type        = number
  default     = 7200
}

variable "presigned_ttl_sec" {
  description = "Validade do link temporário de download do S3 (segundos)."
  type        = number
  default     = 600
}

variable "api_throttle_rate" {
  description = "Limite de requisições por segundo no stage do API Gateway."
  type        = number
  default     = 2
}

variable "api_throttle_burst" {
  description = "Limite de burst no stage do API Gateway."
  type        = number
  default     = 4
}

variable "github_repo" {
  description = "Repositório GitHub (ex: 'usuario/repo') autorizado via OIDC a atualizar a Lambda semanalmente. Deixe vazio para desativar."
  type        = string
  default     = ""
}

variable "create_github_oidc_provider" {
  description = "Define se o Terraform deve criar o provedor OIDC do GitHub Actions (mude para false se já existir na conta AWS)."
  type        = bool
  default     = true
}
