.PHONY: test test-backend test-frontend local-build local-up tf-fmt tf-init tf-validate tf-plan tf-apply tf-output-config tf-destroy upload-cookies

LOCAL_IMAGE ?= ovd-backend:local
COOKIES_FILE ?= cookies.txt

test: test-backend test-frontend

test-backend:
	python3 -m unittest discover -s backend/tests -v

test-frontend:
	node frontend/tests/test_sigv4.mjs
	node frontend/tests/test_frontend_modules.mjs

local-build:
	docker build -t $(LOCAL_IMAGE) backend

local-up: local-build
	docker run --rm -p 127.0.0.1:8080:8080 -e LOCAL_API_TOKEN --entrypoint python3 $(LOCAL_IMAGE) /var/task/local_server.py

tf-fmt:
	terraform fmt -recursive infra

tf-init:
	terraform -chdir=infra init

tf-validate:
	terraform -chdir=infra validate

tf-plan:
	terraform -chdir=infra plan

tf-apply:
	terraform -chdir=infra apply

tf-output-config:
	@terraform -chdir=infra output -raw client_config_b64; echo

tf-destroy:
	terraform -chdir=infra destroy

upload-cookies:
	@test -f "$(COOKIES_FILE)" || (echo "Arquivo $(COOKIES_FILE) não encontrado." && exit 1)
	@BUCKET="$$(terraform -chdir=infra output -raw s3_bucket_name)"; \
	aws s3 cp "$(COOKIES_FILE)" "s3://$$BUCKET/config/cookies.txt" && \
	echo "Cookies enviados para s3://$$BUCKET/config/cookies.txt"
