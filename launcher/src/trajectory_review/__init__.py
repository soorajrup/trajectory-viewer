"""Local review tool for Harbor agent trials."""

__version__ = "0.1.0"

# The Harbor release this build's web files were forked from. The launcher
# refuses to start against any other minor version, because the web app and
# Harbor's server talk over an internal API that changes between releases.
HARBOR_SERIES = "0.32"
