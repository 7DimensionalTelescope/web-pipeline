import logging
import os
from datetime import timedelta

from dotenv import load_dotenv
from flask import Flask, abort, request
from flask_mail import Mail
from flask_cors import CORS

from .auth import load_secret_key

mail = Mail()

load_dotenv()


def create_app():
    app = Flask(__name__, static_folder='../../frontend/build', static_url_path="/static/")
    app.config.from_object('config.Config')
    # Login and operator-action lines are INFO; the default level would drop them.
    app.logger.setLevel(logging.INFO)

    # Signing key for the session cookie issued by /api/validate-password.
    # load_secret_key() raises with instructions if SDT_SECRET_KEY is unset --
    # starting without it would mean handing out forgeable sessions.
    app.secret_key = load_secret_key()

    # The site is HTTPS-only behind nginx, so the session cookie is marked
    # Secure. SameSite=Lax keeps it off cross-site POSTs, which is what stops a
    # third-party page from driving the destructive scheduler endpoints with a
    # logged-in user's cookie.
    app.config.update(
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=os.getenv("SDT_SESSION_COOKIE_SECURE", "1").lower()
        not in ("0", "false", "no"),
        PERMANENT_SESSION_LIFETIME=timedelta(
            hours=float(os.getenv("SDT_SESSION_HOURS", "12"))
        ),
        # Not "session": ToO on the same host uses that name and Path=/.
        SESSION_COOKIE_NAME="sdt_pipeline_session",
        MAX_CONTENT_LENGTH=64 * 1024,
    )

    # Werkzeug 2.2 applies MAX_CONTENT_LENGTH to form parsing only, not to get_json().
    @app.before_request
    def _limit_request_body():
        if (request.content_length or 0) > app.config["MAX_CONTENT_LENGTH"]:
            abort(413)

    mail.init_app(app)

    CORS(app, resources={
        r"/pipeline/api/*": {
            "origins": ["https://proton.snu.ac.kr"],
            "methods": ["GET", "POST"],   # 필요한 것만
            "allow_headers": ["Content-Type", "Authorization"],
            "supports_credentials": True,
            "max_age": 3600               # preflight 캐시
        }
    })
    # Register routes
    with app.app_context():
        from .routes import api_bp
        app.register_blueprint(api_bp)

    # Records host metrics so the dashboard can chart them over time. Started
    # in every uWSGI worker, but only the one that wins an flock does the
    # sampling -- see app/metrics_history.py. Requires `enable-threads` in
    # wsgi.ini; without it /api/status still samples on each poll.
    from . import metrics_history
    metrics_history.start_sampler()

    return app
