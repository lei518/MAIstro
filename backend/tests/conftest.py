"""Point every backend data path at a throwaway folder BEFORE any backend module is
imported, so the tests (and backend.main's module-level Database()) never touch the real
backend/data/maistro.db."""
import os
import tempfile

_data_dir = tempfile.mkdtemp(prefix="maistro-tests-")
os.environ["MAISTRO_DATA_DIR"] = _data_dir
os.environ["MAISTRO_DB_PATH"] = os.path.join(_data_dir, "maistro.db")
