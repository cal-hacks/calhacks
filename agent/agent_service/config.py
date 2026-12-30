"""Settings from the repo-root .env (see .env.example)."""

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(REPO_ROOT / ".env")


@dataclass(frozen=True)
class Settings:
    supabase_url: str
    supabase_secret_key: str
    anthropic_api_key: str
    claude_login: bool
    web_origins: list[str]
    fetch_agent_seed: str
    agentverse_api_key: str
    fetch_port: int
    google_token_file: Path
    google_client_id: str
    google_client_secret: str
    # This service's public base URL (https on Render); Google redirects here.
    public_url: str


def plans_per_day() -> int:
    """How many plans one chat can ask for in 24 hours; 0 means no limit."""
    return int(os.environ.get("PLANS_PER_DAY") or 5)


def load_settings() -> Settings:
    url, key = os.environ.get("SUPABASE_URL", ""), os.environ.get("SUPABASE_SECRET_KEY", "")
    if not url or not key:
        raise RuntimeError(
            "Set SUPABASE_URL and SUPABASE_SECRET_KEY in .env at the repo root "
            "(Supabase dashboard: Project Settings > API Keys)."
        )
    return Settings(
        supabase_url=url,
        supabase_secret_key=key,
        anthropic_api_key=os.environ.get("ANTHROPIC_API_KEY", ""),
        claude_login=os.environ.get("CLAUDE_LOGIN") == "1",
        web_origins=[
            o.strip()
            for o in os.environ.get("WEB_ORIGINS", "*").split(",")
            if o.strip()
        ],
        fetch_agent_seed=os.environ.get("FETCH_AGENT_SEED", ""),
        agentverse_api_key=os.environ.get("AGENTVERSE_API_KEY", ""),
        fetch_port=int(os.environ.get("FETCH_PORT", "8001")),
        google_client_id=os.environ.get("GOOGLE_CLIENT_ID", ""),
        google_client_secret=os.environ.get("GOOGLE_CLIENT_SECRET", ""),
        public_url=os.environ.get("AGENT_PUBLIC_URL", "").rstrip("/"),
        google_token_file=Path(
            os.environ.get("GOOGLE_TOKEN_FILE") or REPO_ROOT / "agent" / ".google_tokens.json"
        ),
    )
