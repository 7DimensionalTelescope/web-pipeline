import os
from dotenv import load_dotenv
load_dotenv()

class Config:
    # create_app() loads this class directly, so this value is what runs in
    # production. Debug mode leaks tracebacks (and an interactive console) to
    # anyone who can trigger a 500; opt in explicitly via FLASK_DEBUG instead.
    DEBUG = os.getenv("FLASK_DEBUG", "0").lower() in ("1", "true", "yes")
    UPLOAD_FOLDER = os.path.join(os.getcwd(), 'data')
    ALLOWED_EXTENSIONS = {'txt', 'data', 'specmode'}
    MAIL_SERVER = 'smtp.gmail.com'
    MAIL_PORT = 587
    MAIL_USE_TLS = True
    MAIL_USERNAME = os.getenv("SDT_MAIL")
    MAIL_PASSWORD = os.getenv("SDT_PASSWORD")
    MAIL_DEFAULT_SENDER = ('7DT Observation Alert', os.getenv("SDT_SENDER")) 

class ProductionConfig(Config):
    DEBUG = False

class DevelopmentConfig(Config):
    DEBUG = True

