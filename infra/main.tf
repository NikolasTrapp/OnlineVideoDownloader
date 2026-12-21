data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  backend_dir = "${path.module}/../backend"
  docker_platform = (
    var.architecture == "arm64" ? "linux/arm64" : "linux/amd64"
  )

  backend_hash = sha256(join("", [
    filesha256("${local.backend_dir}/Dockerfile"),
    filesha256("${local.backend_dir}/requirements.txt"),
    filesha256("${local.backend_dir}/downloader.py"),
    filesha256("${local.backend_dir}/handler.py"),
    var.architecture,
  ]))

  image_tag   = substr(local.backend_hash, 0, 12)
  image_uri   = "${aws_ecr_repository.backend.repository_url}:${local.image_tag}"
  lambda_arn  = "arn:aws:lambda:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:function:${var.project_name}"
  bucket_name = "${var.project_name}-${data.aws_caller_identity.current.account_id}-${data.aws_region.current.name}"
}

# -----------------------------------------------------------------------------
# S3 Bucket (private storage for temporary downloads, job status, optional cookies)
# -----------------------------------------------------------------------------
resource "aws_s3_bucket" "storage" {
  bucket        = local.bucket_name
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "storage" {
  bucket = aws_s3_bucket.storage.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "storage" {
  bucket = aws_s3_bucket.storage.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "storage" {
  bucket = aws_s3_bucket.storage.id

  rule {
    id     = "expire-downloads"
    status = "Enabled"

    filter {
      prefix = "downloads/"
    }

    expiration {
      days = 1
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  rule {
    id     = "expire-jobs"
    status = "Enabled"

    filter {
      prefix = "jobs/"
    }

    expiration {
      days = 1
    }
  }
}

resource "aws_s3_bucket_cors_configuration" "storage" {
  bucket = aws_s3_bucket.storage.id

  cors_rule {
    allowed_origins = var.allowed_origins
    allowed_methods = ["GET", "HEAD"]
    allowed_headers = ["*"]
    expose_headers  = ["Content-Disposition", "Content-Length", "Content-Type"]
    max_age_seconds = 3600
  }
}

resource "aws_s3_bucket_policy" "storage_tls_only" {
  bucket = aws_s3_bucket.storage.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.storage.arn,
          "${aws_s3_bucket.storage.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.storage]
}

# -----------------------------------------------------------------------------
# ECR Repository + Automatic Docker Build & Push
# -----------------------------------------------------------------------------
resource "aws_ecr_repository" "backend" {
  name                 = var.project_name
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = false
  }
}

resource "aws_ecr_lifecycle_policy" "backend" {
  repository = aws_ecr_repository.backend.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Remove untagged images after 1 day"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 1
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "Keep the 2 most recent images to support automatic rollback"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 2
        }
        action = {
          type = "expire"
        }
      }
    ]
  })
}

resource "terraform_data" "docker_build_push" {
  triggers_replace = [
    local.backend_hash,
    aws_ecr_repository.backend.repository_url,
  ]

  provisioner "local-exec" {
    interpreter = ["/bin/bash", "-euo", "pipefail", "-c"]
    command     = <<-EOT
      REGISTRY="$(echo "${aws_ecr_repository.backend.repository_url}" | cut -d'/' -f1)"
      aws ecr get-login-password --region "${data.aws_region.current.name}" | \
        docker login --username AWS --password-stdin "$REGISTRY"
      docker build \
        --platform "${local.docker_platform}" \
        --provenance=false \
        --sbom=false \
        -t "${local.image_uri}" \
        "${local.backend_dir}"
      docker push "${local.image_uri}"
    EOT
  }
}

# -----------------------------------------------------------------------------
# CloudWatch Logs (7-day retention) & IAM Role for Lambda
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.project_name}"
  retention_in_days = 7
}

resource "aws_iam_role" "lambda" {
  name = "${var.project_name}-lambda-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "lambda" {
  name = "${var.project_name}-lambda-policy"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "Logs"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = "${aws_cloudwatch_log_group.lambda.arn}:*"
      },
      {
        Sid    = "S3JobsAndDownloads"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:PutObject"
        ]
        Resource = [
          "${aws_s3_bucket.storage.arn}/downloads/*",
          "${aws_s3_bucket.storage.arn}/jobs/*"
        ]
      },
      {
        Sid      = "S3OptionalCookies"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.storage.arn}/config/cookies.txt"
      },
      {
        Sid      = "SelfInvokeAsync"
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = local.lambda_arn
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# AWS Lambda Function (Container Image)
# -----------------------------------------------------------------------------
resource "aws_lambda_function" "app" {
  function_name = var.project_name
  role          = aws_iam_role.lambda.arn
  package_type  = "Image"
  image_uri     = local.image_uri
  architectures = [var.architecture]
  memory_size   = var.lambda_memory_mb
  timeout       = var.lambda_timeout

  reserved_concurrent_executions = (
    var.lambda_reserved_concurrency >= 0 ? var.lambda_reserved_concurrency : null
  )

  ephemeral_storage {
    size = var.lambda_ephemeral_storage_mb
  }

  environment {
    variables = {
      BUCKET_NAME       = aws_s3_bucket.storage.bucket
      MAX_FILESIZE_MB   = tostring(var.max_filesize_mb)
      MAX_DURATION_SEC  = tostring(var.max_duration_sec)
      COOKIES_S3_KEY    = "config/cookies.txt"
      PRESIGNED_TTL_SEC = tostring(var.presigned_ttl_sec)
      JOB_TIMEOUT_SEC   = tostring(var.lambda_timeout + 60)
    }
  }

  depends_on = [
    terraform_data.docker_build_push,
    aws_iam_role_policy.lambda,
    aws_cloudwatch_log_group.lambda,
  ]

  lifecycle {
    # The weekly GitHub Actions OIDC workflow updates image_uri independently.
    ignore_changes = [image_uri]
  }
}

resource "terraform_data" "lambda_image_sync" {
  triggers_replace = [
    local.image_uri,
    aws_lambda_function.app.arn,
  ]

  provisioner "local-exec" {
    interpreter = ["/bin/bash", "-euo", "pipefail", "-c"]
    command     = <<-EOT
      aws lambda update-function-code \
        --function-name "${aws_lambda_function.app.function_name}" \
        --image-uri "${local.image_uri}" \
        --region "${data.aws_region.current.name}" >/dev/null
      aws lambda wait function-updated-v2 \
        --function-name "${aws_lambda_function.app.function_name}" \
        --region "${data.aws_region.current.name}"
    EOT
  }

  depends_on = [
    terraform_data.docker_build_push,
    aws_lambda_function.app,
  ]
}

resource "aws_lambda_function_event_invoke_config" "app" {
  function_name                = aws_lambda_function.app.function_name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

# -----------------------------------------------------------------------------
# API Gateway HTTP API (native CORS OPTIONS + AWS_IAM SigV4 on routes)
# -----------------------------------------------------------------------------
resource "aws_apigatewayv2_api" "http" {
  name          = "${var.project_name}-api"
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = var.allowed_origins
    allow_methods = ["GET", "POST", "OPTIONS"]
    allow_headers = [
      "content-type",
      "authorization",
      "x-amz-date",
      "x-amz-content-sha256",
      "x-amz-security-token",
    ]
    max_age = 3600
  }
}

resource "aws_apigatewayv2_integration" "lambda" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.app.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "post_jobs" {
  api_id             = aws_apigatewayv2_api.http.id
  route_key          = "POST /jobs"
  authorization_type = "AWS_IAM"
  target             = "integrations/${aws_apigatewayv2_integration.lambda.id}"
}

resource "aws_apigatewayv2_route" "get_job" {
  api_id             = aws_apigatewayv2_api.http.id
  route_key          = "GET /jobs/{id}"
  authorization_type = "AWS_IAM"
  target             = "integrations/${aws_apigatewayv2_integration.lambda.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit  = var.api_throttle_rate
    throttling_burst_limit = var.api_throttle_burst
  }
}

resource "aws_lambda_permission" "apigw" {
  statement_id  = "AllowExecutionFromAPIGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.app.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http.execution_arn}/*/*"
}

# -----------------------------------------------------------------------------
# Least-Privilege IAM Client User (ONLY execute-api:Invoke on these 2 routes)
# -----------------------------------------------------------------------------
resource "aws_iam_user" "client" {
  name = "${var.project_name}-client"
}

resource "aws_iam_access_key" "client" {
  user = aws_iam_user.client.name
}

resource "aws_iam_user_policy" "client" {
  name = "${var.project_name}-client-invoke-only"
  user = aws_iam_user.client.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowOnlyDownloaderRoutes"
        Effect = "Allow"
        Action = ["execute-api:Invoke"]
        Resource = [
          "${aws_apigatewayv2_api.http.execution_arn}/$default/POST/jobs",
          "${aws_apigatewayv2_api.http.execution_arn}/$default/GET/jobs/*",
        ]
      }
    ]
  })
}

# -----------------------------------------------------------------------------
# Monthly Cost Safety Alert (optional when alert_email is provided)
# -----------------------------------------------------------------------------
resource "aws_budgets_budget" "monthly" {
  count        = var.alert_email != "" ? 1 : 0
  name         = "${var.project_name}-monthly-1usd"
  budget_type  = "COST"
  limit_amount = "1.0"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

# -----------------------------------------------------------------------------
# Optional GitHub Actions OIDC Role (weekly yt-dlp auto-update, zero static keys)
# -----------------------------------------------------------------------------
resource "aws_iam_openid_connect_provider" "github" {
  count = var.github_repo != "" && var.create_github_oidc_provider ? 1 : 0

  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1", "1c58a3a8518e8759bf075b76b750d4f2df264fcd"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.github_repo != "" && !var.create_github_oidc_provider ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"
}

resource "aws_iam_role" "github_updater" {
  count = var.github_repo != "" ? 1 : 0
  name  = "${var.project_name}-gh-updater"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = (
            var.create_github_oidc_provider
            ? aws_iam_openid_connect_provider.github[0].arn
            : data.aws_iam_openid_connect_provider.github[0].arn
          )
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repo}:ref:refs/heads/main"
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "github_updater" {
  count = var.github_repo != "" ? 1 : 0
  name  = "${var.project_name}-gh-updater-policy"
  role  = aws_iam_role.github_updater[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ECRAuth"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "ECRPush"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer"
        ]
        Resource = aws_ecr_repository.backend.arn
      },
      {
        Sid    = "LambdaCodeUpdateOnly"
        Effect = "Allow"
        Action = [
          "lambda:UpdateFunctionCode",
          "lambda:GetFunctionConfiguration",
          "lambda:GetFunction",
          "lambda:InvokeFunction"
        ]
        Resource = aws_lambda_function.app.arn
      }
    ]
  })
}
