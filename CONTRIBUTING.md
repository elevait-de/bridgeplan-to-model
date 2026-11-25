# Contributing

Thank you for contributing to this project. Here is how to set up a local development environment and run checks before committing.

## Prerequisites

- Python 3.12+
- Node.js 20.19+ (or 22.12+) and npm
- Optional: `uv` (`https://docs.astral.sh/uv/`)

## Development Setup

1. Install Python dependencies (with dev tools):

```bash
uv sync --extra develop
# or in an active virtualenv:
pip install -e ".[develop]"
```

2. Install frontend dependencies:

```bash
cd web
npm install
```

3. (Optional) Install pre-commit hooks:

```bash
pre-commit install
# or: nox -s pre_commit_install
```

## Running Checks

### Nox (all checks)

```bash
nox              # runs pre_commit, lint, type_check, test, web-check
nox -s check_all # format_check, lint, type_check, test
nox -l           # list all sessions
```

### Python directly

```bash
ruff check src tests
ruff format --check src tests
mypy src
pytest -v
```

### Frontend directly

```bash
cd web
npm run check      # ESLint + TypeScript check
npm test           # Vitest unit tests
npm run build      # production bundle in web/dist/
npm run format     # Prettier
```

## Code Conventions

- **Python**: Python 3.12+ built-in generics (`list`, `dict`), `Path.read_text()`/`write_text()` for text I/O, strict `mypy` type hints, NumPy-style docstrings, and `ruff` formatting (88-char line length default / project rules in `pyproject.toml`).
- **Frontend**: React 19 + TypeScript + Tailwind CSS, formatted with Prettier and linted with ESLint.
- **Commits**: Use clear, present-tense commit messages (Conventional Commits style such as `feat(...)`, `fix(...)`, `docs(...)` is preferred).
