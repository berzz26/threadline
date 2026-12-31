PORT ?= 4600
PAPERS_MAP ?= chatgpt

.PHONY: help run web api mcp build bake install typecheck

help:
	@echo "threadLine commands:"
	@echo "  make run web     Run frontend dev server (Vite HMR)"
	@echo "  make run api     Run backend server (Atlas UI + /api/chat + /mcp on :$(PORT))"
	@echo "  make run mcp     Run standalone MCP server over stdio"
	@echo "  make build       Build frontend into apps/web/dist"
	@echo "  make bake        Re-bake Conversations/ into data/build/$(PAPERS_MAP)/serve"
	@echo "  make install     Install workspace dependencies"
	@echo "  make typecheck   Typecheck frontend"

run:
	@if [ -z "$(filter-out run,$(MAKECMDGOALS))" ]; then \
		echo "Specify what to run: 'make run web', 'make run api', or 'make run mcp'"; \
		exit 1; \
	fi

web:
	bun run dev:web

api:
	PORT=$(PORT) PAPERS_MAP=$(PAPERS_MAP) bun run start

mcp:
	PAPERS_MAP=$(PAPERS_MAP) bun run mcp

build:
	bun run build

bake:
	bun run bake

install:
	bun install

typecheck:
	bun run typecheck
