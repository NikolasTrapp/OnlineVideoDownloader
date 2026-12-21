output "api_endpoint" {
  description = "Endpoint HTTPS do API Gateway HTTP API."
  value       = aws_apigatewayv2_api.http.api_endpoint
}

output "s3_bucket_name" {
  description = "Nome do bucket S3 privado (use para enviar config/cookies.txt se necessário)."
  value       = aws_s3_bucket.storage.bucket
}

output "ecr_repository_url" {
  description = "URL do repositório ECR da imagem da Lambda."
  value       = aws_ecr_repository.backend.repository_url
}

output "lambda_function_name" {
  description = "Nome da função AWS Lambda."
  value       = aws_lambda_function.app.function_name
}

output "client_access_key_id" {
  description = "Access Key ID do usuário IAM de menor privilégio."
  value       = aws_iam_access_key.client.id
  sensitive   = true
}

output "client_secret_access_key" {
  description = "Secret Access Key do usuário IAM de menor privilégio."
  value       = aws_iam_access_key.client.secret
  sensitive   = true
}

output "client_config_b64" {
  description = "Código base64 único para colar em 'Configurar' no frontend."
  value = base64encode(jsonencode({
    apiUrl          = aws_apigatewayv2_api.http.api_endpoint
    region          = data.aws_region.current.name
    s3Host          = "${aws_s3_bucket.storage.bucket}.s3.${data.aws_region.current.name}.amazonaws.com"
    accessKeyId     = aws_iam_access_key.client.id
    secretAccessKey = aws_iam_access_key.client.secret
  }))
  sensitive = true
}

output "github_updater_role_arn" {
  description = "ARN da role IAM OIDC para configurar em AWS_UPDATER_ROLE_ARN nas Variables do GitHub Actions."
  value       = var.github_repo != "" ? aws_iam_role.github_updater[0].arn : null
}
