# Makefile for Beyond Compare Clone (React 19 + TypeScript + Vite)

DEFAULT := dev
.DEFAULT_GOAL := $(DEFAULT)

.PHONY: help dev build preview typecheck lint test test-unit test-e2e install clean

## Help
help: ## Show this help
	@echo "Usage: make [target]"
	@echo ""
	@echo "Targets:"
	@awk 'BEGIN {FS = "## "} /^[a-zA-Z_-]+:.*## / {sub(/:.*/, "", $$1); printf "  %-20s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

## Development
dev: ## Start Vite dev server on http://localhost:1420
	pnpm dev

preview: ## Preview the production build
	pnpm preview

## Build
build: ## Typecheck + production build to dist/
	pnpm build

## Quality
typecheck: ## Run TypeScript type checking
	pnpm typecheck

lint: ## Run ESLint
	pnpm lint

## Testing
test: ## Run unit tests + Playwright UI tests
	pnpm test:unit && pnpm test:e2e

test-unit: ## Run engine unit tests only (vitest)
	pnpm test:unit

test-e2e: ## Run Playwright UI tests only
	pnpm test:e2e

## Setup
install: ## Install Node.js dependencies
	pnpm install

## Maintenance
clean: ## Remove build artifacts
	rm -rf dist node_modules/.vite test-results playwright-report
