"""Zero-dependency Python SDK for Company in a Box (`from companyos import CompanyOS`)."""

from __future__ import annotations

import json
import os
from typing import Any
import urllib.error
import urllib.parse
import urllib.request


class CompanyOSError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.message = message


class CompanyOS:
    """Programmatic Python client for a local or remote Company in a Box server."""

    def __init__(
        self,
        base_url: str | None = None,
        token: str | None = None,
        timeout: float = 60.0,
    ) -> None:
        port = os.environ.get("PORT", "4747")
        self.base_url = (base_url or os.environ.get("COMPANYOS_URL") or f"http://127.0.0.1:{port}").rstrip("/")
        self.token = token if token is not None else os.environ.get("PIVOT_DASHBOARD_TOKEN", "").strip() or None
        self.timeout = timeout

    def _request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        url = f"{self.base_url}{path if path.startswith('/') else '/' + path}"
        headers = {"Accept": "application/json", "User-Agent": "companyos-python/0.2.0"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        payload: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode("utf-8")

        req = urllib.request.Request(url, data=payload, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace")
            try:
                msg = json.loads(raw).get("error") or raw
            except Exception:
                msg = raw or err.reason
            raise CompanyOSError(err.code, str(msg)) from None

    def ready(self) -> bool:
        try:
            res = self._request("GET", "/readyz")
            return bool(res)
        except Exception:
            return False

    def overview(self) -> dict[str, Any]:
        return self._request("GET", "/api/os/overview")

    def digest(self, hours: int = 24) -> dict[str, Any]:
        return self._request("GET", f"/api/os/digest?hours={int(hours)}")

    def templates(self) -> list[dict[str, Any]]:
        return self._request("GET", "/api/os/templates").get("templates", [])

    def create_company(
        self,
        idea: str,
        *,
        display_name: str | None = None,
        model_provider: str = "anthropic",
        build_mode: str = "interactive_demo",
        budget_usd: float = 5.0,
        desk_only: bool = True,
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            "/api/os/companies",
            {
                "idea": idea,
                "displayName": display_name,
                "modelProvider": model_provider,
                "buildMode": build_mode,
                "budgetUsd": budget_usd,
                "deskOnly": desk_only,
            },
        )

    def brain_dump(self, text: str, *, max_companies: int = 5, desk_only: bool = True) -> dict[str, Any]:
        return self._request(
            "POST",
            "/api/os/brain-dump",
            {"text": text, "maxCompanies": max_companies, "deskOnly": desk_only},
        )

    def spawn(self, ideas: list[str], *, budget_usd_each: float = 5.0, desk_only: bool = False) -> dict[str, Any]:
        return self._request(
            "POST",
            "/api/os/spawn",
            {"ideas": ideas, "budgetUsdEach": budget_usd_each, "deskOnly": desk_only},
        )

    def fork(self, source: str, *, localize: str | None = None, desk_only: bool = True) -> dict[str, Any]:
        return self._request(
            "POST",
            "/api/os/fork",
            {"source": source, "localize": localize, "deskOnly": desk_only},
        )

    def hunt_population(self, population_query: str, *, geography: str | None = None, max_entities: int = 10) -> dict[str, Any]:
        return self._request(
            "POST",
            "/api/os/populations",
            {"populationQuery": population_query, "geography": geography, "maxEntities": max_entities},
        )

    def architect(self, company_id: str, instruction: str) -> dict[str, Any]:
        cid = urllib.parse.quote(company_id, safe="")
        return self._request("POST", f"/api/os/companies/{cid}/architect", {"instruction": instruction})

    def run_agent(self, company_id: str, agent_slug: str, *, directive: str | None = None) -> dict[str, Any]:
        cid = urllib.parse.quote(company_id, safe="")
        aid = urllib.parse.quote(agent_slug, safe="")
        return self._request("POST", f"/api/os/companies/{cid}/agents/{aid}/run", {"directive": directive})

    def free_work(self, company_id: str, target_org: str, *, target_person: str | None = None, target_email: str | None = None) -> dict[str, Any]:
        cid = urllib.parse.quote(company_id, safe="")
        return self._request(
            "POST",
            f"/api/os/companies/{cid}/free-work",
            {"targetOrg": target_org, "targetPerson": target_person, "targetEmail": target_email},
        )

    def build_product(self, company_id: str, *, tier: str = "interactive_demo") -> dict[str, Any]:
        cid = urllib.parse.quote(company_id, safe="")
        return self._request("POST", f"/api/os/companies/{cid}/build-product", {"tier": tier})

    STACK_ACTIONS = ("stripe-connect", "payment-link", "incorporate", "dns", "domain", "github")

    def provision_stack(self, company_id: str, actions: list[str], **kwargs: Any) -> dict[str, Any]:
        """Run stack steps for a company, one request each. `actions` are names from STACK_ACTIONS."""
        cid = urllib.parse.quote(company_id, safe="")
        unknown = [a for a in actions if a not in self.STACK_ACTIONS]
        if unknown:
            raise ValueError(f"Unknown stack action(s): {', '.join(unknown)}. Choose from: {', '.join(self.STACK_ACTIONS)}")
        return {a: self._request("POST", f"/api/os/companies/{cid}/stack/{a}", dict(kwargs)) for a in actions}

    def swipe_deck(self) -> list[dict[str, Any]]:
        return self._request("GET", "/api/os/swipe").get("cards", [])

    def swipe(self, card_id: str, decision: str, *, reason: str | None = None, edited_body: str | None = None) -> dict[str, Any]:
        sid = urllib.parse.quote(card_id, safe="")
        return self._request(
            "POST",
            f"/api/os/swipe/{sid}/decide",
            {"decision": decision, "reason": reason, "editedBody": edited_body},
        )

    def mcp_call(self, tool_name: str, arguments: dict[str, Any] | None = None) -> Any:
        rpc = self._request(
            "POST",
            "/api/os/mcp",
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool_name, "arguments": arguments or {}}},
        )
        if "error" in rpc:
            raise CompanyOSError(400, str(rpc["error"]))
        return rpc.get("result")
