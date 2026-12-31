PORT ?= 4600
PAPERS_MAP ?= chatgpt

.PHONY: help run web api build bake install typecheck

help:
	@echo "Usage:"
	@echo "  make run web     Run frontend dev server (Vite HMR)"
	@echo "  make run api     Run backend server (Bun API + built UI on :$(PORT))"
	@echo "  make build       Build frontend into apps/web/dist"
	@echo "  make bake        Re-bake Conversations/ into data/build/$(PAPERS_MAP)/serve"
	@echo "  make install     Install workspace dependencies"
	@echo "  make typecheck   Typecheck web and server"

run:
	@if [ -z "$(filter-out run,$(MAKECMDGOALS))" ]; then \
		echo "Specify what to run: 'make run web' or 'make run api'"; \
		exit 1; \
	fi

web:
	bun run dev:web

api:
	PORT=$(PORT) PAPERS_MAP=$(PAPERS_MAP) bun run start

build:
	bun run build

bake:
	bun run bake

install:
	bun install

typecheck:
	bun run typecheck
