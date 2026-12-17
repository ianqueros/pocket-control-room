# One entry point for the workflows that matter. CI runs these same targets.
# Each recipe is a thin call into the service's own tooling; longer logic lives in scripts/.

DEMO := docker compose --env-file demo/demo.env
PLAYWRIGHT_FLAGS ?=
GOVULNCHECK := golang.org/x/vuln/cmd/govulncheck@v1.11.0
PIP_AUDIT := pip-audit@2.10.1

.DEFAULT_GOAL := help
.PHONY: help doctor demo demo-down demo-smoke check check-server check-worker check-tasks \
	check-agents check-collector check-app audit build e2e-browsers e2e secrets screenshots ci

help: ## List targets
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  %-16s %s\n", $$1, $$2}'

doctor: ## Check that the required tools and versions are installed
	@scripts/dev/doctor.sh

demo: ## Start the demo on http://localhost:8080 (Ctrl-C stops it)
	$(DEMO) up --build

demo-down: ## Stop the demo and delete its data
	$(DEMO) down --volumes

demo-smoke: ## Start the demo from scratch, check the board and tasks, then remove it
	@scripts/dev/demo-smoke.sh

check: check-server check-worker check-tasks check-agents check-collector check-app ## Lint, types, unit and integration tests for every service

check-server:
	cd server && uv run --locked ruff check . && uv run --locked ruff format --check . \
		&& uv run --locked mypy src alembic tests && uv run --locked pytest -q

check-worker:
	@scripts/dev/check-go.sh worker

check-tasks:
	@scripts/dev/check-go.sh tasks

check-agents:
	@scripts/dev/check-go.sh agents
	cd agents/omp-extension && bun test

check-collector:
	cd collector && uv run --locked ruff check pocket-collect . \
		&& uv run --locked ruff format --check pocket-collect . \
		&& uv run --locked mypy pocket-collect . \
		&& uv run --locked python -m unittest discover

check-app:
	cd app && pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm format:check \
		&& pnpm test && pnpm test:gateway && pnpm build

audit: ## Scan Go, Python and app runtime dependencies for vulnerabilities
	cd worker && go run $(GOVULNCHECK) ./...
	cd tasks && go run $(GOVULNCHECK) ./...
	cd agents && go run $(GOVULNCHECK) ./...
	cd server && bash -o pipefail -c '\
		uv export --locked --no-dev --no-emit-project --format requirements-txt | \
			uvx --python "$$(uv python find)" $(PIP_AUDIT) --require-hashes --disable-pip -r /dev/stdin'
	cd app && pnpm audit --prod

build: ## Build every container image, demo included
	$(DEMO) build

e2e-browsers: ## Install the Playwright browsers (CI adds PLAYWRIGHT_FLAGS=--with-deps)
	cd app && pnpm install --frozen-lockfile && pnpm exec playwright install $(PLAYWRIGHT_FLAGS) chromium webkit

e2e: ## Browser tests (Chromium, WebKit) against an isolated Compose project
	bash app/e2e/run.sh

secrets: ## Scan the working tree for secrets with Gitleaks (in Docker)
	@scripts/dev/secrets-scan.sh

screenshots: ## Regenerate the README screenshots from a fresh demo
	@scripts/dev/readme-screenshots.sh

ci: doctor check build demo-smoke e2e secrets audit ## Everything CI runs, in the same order
