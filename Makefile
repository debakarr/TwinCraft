# Makefile for Beyond Compare Clone (Tauri 2 + React 19 + TypeScript + Vite)
#
# Usage:
#   make              # Run default target (dev-browser)
#   make <target>     # Run a specific target
#   make help         # Show all available targets
#
# Requirements:
#   - Node.js + pnpm (all targets)
#   - Rust + Cargo (only for native targets: dev-native, build-native, install-all)
#   - make (Unix: built-in; Windows: Git Bash, MSYS2, or WSL)

DEFAULT := dev-browser
.DEFAULT_GOAL := $(DEFAULT)

.PHONY: help dev-browser dev-native build-browser build-native \
        typecheck lint test test-ui install install-all clean

## Help
help: ## Show this help
	@echo "Usage: make [target]"
	@echo ""
	@echo "Targets:"
	@awk 'BEGIN {FS = "## "} /^[a-zA-Z_-]+:.*## / {sub(/:.*/, "", $$1); printf "  %-20s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

## Development
dev-browser: ## Start Vite dev server (browser only, no Rust needed)
	pnpm dev

dev-native: ## Start Tauri desktop app in dev mode (requires Rust)
	pnpm tauri:dev

## Build
build-browser: ## Build web frontend only (output to dist/)
	pnpm build

build-native: ## Build native desktop app (installers in src-tauri/target/release/bundle/)
	pnpm tauri:build

## Quality
typecheck: ## Run TypeScript type checking
	pnpm typecheck

lint: ## Run ESLint
	pnpm lint

## Testing
test: ## Run Playwright UI tests
	pnpm test

test-ui: test ## Alias for test

## Setup
install: ## Install Node.js dependencies
	pnpm install

install-all: ## Install Node.js and Rust dependencies
	pnpm install
	cd src-tauri && cargo fetch

## Maintenance
clean: ## Remove build artifacts (dist/, node_modules/.vite/, src-tauri/target/)
	rm -rf dist node_modules/.vite src-tauri/target
