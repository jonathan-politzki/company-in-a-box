"""Company in a Box (`company-in-a-box`) — Self-bootstrapping CLI, MCP server launcher & Python SDK."""

from .bootstrap import DoctorReport, SetupResult, doctor, ensure_setup
from .client import CompanyOS, CompanyOSError

__version__ = "0.2.0"
__all__ = [
    "CompanyOS",
    "CompanyOSError",
    "DoctorReport",
    "SetupResult",
    "__version__",
    "doctor",
    "ensure_setup",
]
