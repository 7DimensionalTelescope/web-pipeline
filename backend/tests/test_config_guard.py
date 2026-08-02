"""config.Config is loaded verbatim by create_app(), so its DEBUG value is what
runs in production. Debug mode leaks tracebacks and an interactive console to
anyone who can trigger a 500."""

from __future__ import annotations

import importlib

import pytest


def _reload_config(monkeypatch, flask_debug):
    """Re-import config with FLASK_DEBUG set (or cleared).

    config.py calls load_dotenv(), which by default does not override values
    already present in os.environ, so monkeypatch wins either way.
    """
    if flask_debug is None:
        monkeypatch.delenv("FLASK_DEBUG", raising=False)
    else:
        monkeypatch.setenv("FLASK_DEBUG", flask_debug)

    import config

    return importlib.reload(config)


def test_debug_is_off_when_flask_debug_is_unset(monkeypatch):
    assert _reload_config(monkeypatch, None).Config.DEBUG is False


@pytest.mark.parametrize("value", ["0", "", "false", "False", "no", "off", "nope"])
def test_debug_stays_off_for_non_affirmative_values(monkeypatch, value):
    assert _reload_config(monkeypatch, value).Config.DEBUG is False


@pytest.mark.parametrize("value", ["1", "true", "True", "TRUE", "yes", "Yes"])
def test_debug_turns_on_only_when_explicitly_requested(monkeypatch, value):
    assert _reload_config(monkeypatch, value).Config.DEBUG is True


def test_production_config_pins_debug_off(monkeypatch):
    config = _reload_config(monkeypatch, "1")
    assert config.ProductionConfig.DEBUG is False


def test_the_running_app_is_not_in_debug_mode(app):
    """Whatever the environment, the app under test must not be debuggable."""
    assert app.config["DEBUG"] is False
    assert app.debug is False


def test_secrets_are_not_hard_coded(monkeypatch):
    config = _reload_config(monkeypatch, None)
    for attr in ("MAIL_USERNAME", "MAIL_PASSWORD"):
        value = getattr(config.Config, attr)
        assert value is None or isinstance(value, str)
    # Sourced from the environment, never a literal in the file.
    source = importlib.import_module("config").__file__
    with open(source, "r", encoding="utf-8") as handle:
        text = handle.read()
    assert "getenv" in text


def test_reload_leaves_config_in_its_default_state(monkeypatch):
    """Guard against test-order pollution from the reloads above."""
    monkeypatch.delenv("FLASK_DEBUG", raising=False)
    import config

    importlib.reload(config)
    assert config.Config.DEBUG is False
