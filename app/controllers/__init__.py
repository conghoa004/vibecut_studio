"""MVC Controllers package."""

from app.controllers.dashboard_controller import router as dashboard_router
from app.controllers.media_controller import router as media_router
from app.controllers.render_controller import router as render_router

__all__ = ["dashboard_router", "media_router", "render_router"]
