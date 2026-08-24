# Makefile for Beyond Compare Clone (React 19 + TypeScript + Vite)

DEFAULT := dev
.DEFAULT_GOAL := $(DEFAULT)

.PHONY: help dev build preview typecheck lint test test-unit test-e2e install clean dev-electron start dist dist-linux dist-mac dist-mac-open open icons probe

## Help
help: ## Show this help
	@echo "Usage: make [target]"
	@echo ""
	@echo "Targets:"
	@awk 'BEGIN {FS = "## "} /^[a-zA-Z0-9._-]+:.*## / {sub(/:.*/, "", $$1); printf "  %-20s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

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

## Desktop (Electron)
dev-electron: ## Run Electron against Vite dev server (run `make dev` in another terminal first)
	VITE_DEV_SERVER_URL=http://localhost:1420 pnpm start

start: ## Run Electron against built dist/ (needs `make build` first)
	pnpm start

dist: ## Build web + native package for current OS (AppImage/deb on Linux, dmg on macOS)
	pnpm dist

dist-linux: ## Build Linux AppImage + deb (run on Linux)
	pnpm dist:linux

dist-mac: ## Build macOS dmg (run on macOS)
	pnpm dist:mac

dist-mac-open: ## Build macOS dmg+zip and open (macOS only)
	pnpm dist:mac && (open release/*.dmg 2>/dev/null || open release/mac/*.app 2>/dev/null || open release/*.zip 2>/dev/null || echo "Build done — open release/ manually")

open: ## Build web + run Electron immediately (no installer, works on macOS/Linux)
	pnpm build && pnpm start

icons: ## Regenerate app icons from public/beyond-compare.svg
	pnpm icons

probe: ## Launch the real Electron app headlessly and print drag/dark-mode computed styles
	node scripts/electron-probe.mjs

## Setup
install: ## Install Node.js dependencies
	pnpm install

## Maintenance
clean: ## Remove build artifacts
	rm -rf dist node_modules/.vite test-results playwright-report release
