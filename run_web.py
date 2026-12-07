"""Launcher script for VibeCut Studio FastAPI MVC Web Application."""

import uvicorn


def main() -> None:
    uvicorn.run(
        "app.main:app",
        host="127.0.0.1",
        port=8008,
        reload=True,
    )


if __name__ == "__main__":
    main()