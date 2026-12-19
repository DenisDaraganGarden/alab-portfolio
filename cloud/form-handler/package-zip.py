"""Build an allowlisted ZIP with installed, locked runtime dependencies; no secrets."""
import argparse
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

parser = argparse.ArgumentParser()
parser.add_argument('output', type=Path)
args = parser.parse_args()
root = Path(__file__).resolve().parent
if not (root / 'node_modules/ydb-sdk/package.json').is_file():
    raise SystemExit('Run npm ci --omit=dev --ignore-scripts in cloud/form-handler first')
args.output.parent.mkdir(parents=True, exist_ok=True)
files = [root / name for name in ('index.js', 'package.json', 'package-lock.json')]
for name in ('lib', 'node_modules'):
    files.extend(path for path in (root / name).rglob('*') if path.is_file())
with ZipFile(args.output, 'w', compression=ZIP_DEFLATED, compresslevel=6) as archive:
    for path in sorted(files):
        archive.write(path, path.relative_to(root).as_posix())
print(args.output.resolve())
