from pathlib import Path
import itertools, subprocess, os
d = Path(os.environ['PSI_DEPS'])
args = ['--edition=2021', 'consume.rs', '-C', 'panic=abort']
for path in [d, *d.glob('*/*/out')]:
    args.append('-Ldependency=' + str(path))
names = ['psibase', 'p256', 'psio', 'tokio', 'reqwest']
choices = [list((d / name).glob('*/out/lib' + name + '*.rlib')) + list(d.glob('lib' + name + '-*.rlib')) for name in names]
if not all(choices):
    raise SystemExit('Set PSI_DEPS to a matching psibase CLI release/build or release/deps directory')
reference = choices[0][0].stat().st_mtime
for c in choices:
    c.sort(key=lambda p: abs(p.stat().st_mtime - reference))
for paths in itertools.product(*choices):
    extra = [opt for name, path in zip(names, paths) for opt in ('--extern', name + '=' + str(path))]
    Path('rustargs').write_text('\n'.join(args + extra) + '\n')
    proc = subprocess.run(['rustc', '@rustargs', '--emit=metadata'], text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if proc.returncode == 0:
        print('Matched dependencies', flush=True)
        subprocess.run(['rustc', '@rustargs'], check=True)
        break
    Path('compile-errors.log').write_text(proc.stdout)
    if 'incompatible' in proc.stdout or 'cannot find crate' in proc.stdout:
        raise SystemExit('Build dependencies do not match rustc. See compile-errors.log.')
else:
    raise SystemExit('Cannot compile. See compile-errors.log.')
