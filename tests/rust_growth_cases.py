"""Fixed Rust recursion labels, collected by the language suite."""
import json
from pathlib import Path
import subprocess
import sys

SCANNER = Path(__file__).resolve().parents[1] / 'plugins/deadlion/skills/performance/scripts/dl-analyze'

# id, expected review dimension (None = no branching obligation), literal source
RUST = [
    ('separate', 'fuel', 'fn step(fuel:u32) { if fuel<3 {return;} step(fuel-1); step(fuel-3); }'),
    ('separate-exit', None, 'fn step(fuel:u32)->u32 { let a=step(fuel-1); return a; let b=step(fuel-2); b }'),
    ('exclusive', None, 'fn step(fuel:u32)->u32 { if fuel<2 {return 1;} if fuel%2==1 {step(fuel-1)} else {step(fuel-2)} }'),
    ('early-return', None, 'fn step(fuel:u32)->u32 { if fuel<2 {return 1;} if fuel%2==1 {return step(fuel-1);} step(fuel-2) }'),
    ('self', 'fuel', 'struct S; impl S {fn step(&self,fuel:u32)->u32 {if fuel<3 {return 1;} let a=self.step(fuel-2); let b=self.step(fuel-1); a+b}}'),
    ('different-receiver', None, 'struct S; impl S {fn step(&self,other:&S,fuel:u32)->u32 { other.step(self,fuel-2)+self.step(other,fuel-1) }}'),
    ('multiarg-forward', 'idx', 'fn choose(hi:u32,idx:u32,acc:u32)->u32 { if idx>=hi {return acc;} choose(hi,idx+1,acc)+choose(hi,idx+2,acc+1) }'),
    ('nonformal', None, 'fn choose(hi:u32,idx:u32)->u32 {let fixed=2; choose(fixed-1,idx)+choose(fixed-1,idx)}'),
    ('wrong-slot', None, 'fn choose(hi:u32,idx:u32)->u32 {choose(idx-1,idx)+choose(idx-2,idx)}'),
    ('loop-self', 'left', 'struct S; impl S {fn visit(&self,limit:u32,left:u32) { if left<2 {return;} for _j in 0..limit {self.visit(limit,left-1);} }}'),
    ('singleton-loop', None, 'fn visit(left:u32) { if left==0 {return;} for _j in 0..1 { visit(left-1); } }'),
    ('loop-exit', None, 'fn visit(left:u32) {if left==0 {return;} for _j in 0..left {visit(left-1); break;} }'),
    ('divide', None, 'fn visit(left:u32)->u32 {if left<2 {return 1;} let a=visit(left/2); let b=visit(left/3); a+b}'),
    ('self-forward', 'pos', 'struct S; impl S {fn pick(&self,hi:u32,pos:u32)->u32 {if pos>=hi {return 1;} self.pick(hi,pos+1)+self.pick(hi,pos+1)}}'),
    ('straight-line-gap', 'fuel', 'fn step(fuel:u32)->u32 { if fuel<2 {return 1;} let a=step(fuel-1); let fee=fuel+2; let b=step(fuel-2); a+b+fee }'),
    ('unreachable-pair', None, 'fn step(fuel:u32)->u32 { return 1; step(fuel-1)+step(fuel-2) }'),
    ('shadowed-parameter', None, 'fn step(fuel:u32)->u32 { let fuel=3; step(fuel-1)+step(fuel-2) }'),
]


def test_rust_recursion_boundary(tmp_path):
    paths = []
    for case, _, source in RUST:
        path = tmp_path / (case + '.rs')
        path.write_text(source)
        paths.append(path)
    run = subprocess.run([sys.executable, SCANNER, '--json', '--no-call-paths', *paths],
                         cwd=tmp_path, capture_output=True, text=True, check=True)
    data = json.loads(run.stdout)
    assert 'ast-grep' in data['checked_tools']
    reviewed = {(Path(r['file']).stem, r['growth']['dimension']) for r in data['diagnostics']
                if r.get('growth', {}).get('reviewRequired') and r['growth']['operation'] == 'branching-recursion'}
    assert reviewed == {(case, dim) for case, dim, _ in RUST if dim is not None}
