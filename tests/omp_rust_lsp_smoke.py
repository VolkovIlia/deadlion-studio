"""Required live Rust freshness regression on the qualified native OMP runtime."""
from http.server import HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from omp_engineering_smoke import Transport, trial
from omp_stability_smoke import environment, write

FILE = "src/lib.rs"
INITIAL = "pub fn answer() -> u32 { 1 }\n#[cfg(test)] mod tests;\n"
BROKEN = 'pub fn answer() -> u32 { let value: u32 = "wrong"; value }\n#[cfg(test)] mod tests;\n'
CLEAN = "pub fn answer() -> u32 { let value: u32 = 42; value }\n#[cfg(test)] mod tests;\n"


def cargo_project(root, server):
    source, env = environment(root, server)
    (source / "src").mkdir(exist_ok=True)
    (source / "Cargo.toml").write_text('[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n')
    (source / ".gitignore").write_text("target/\n")
    (source / FILE).write_text(INITIAL)
    (source / "src/tests.rs").write_text("#[test]\nfn value_positive() { assert!(super::answer()>0); }\n")
    env = {**env, "RUSTUP_HOME": os.environ.get("RUSTUP_HOME", str(Path.home()/".rustup")),
           "CARGO_HOME": os.environ.get("CARGO_HOME", str(Path.home()/".cargo"))}
    toolchain = subprocess.check_output(["rustup", "show", "active-toolchain"], text=True).split()[0]
    env["RUSTUP_TOOLCHAIN"] = toolchain
    subprocess.run(["rust-analyzer","--version"],env=env,check=True)
    subprocess.run(["cargo","generate-lockfile","--offline"],cwd=source,env=env,check=True)
    policy = root / "policy.json"
    policy.write_text(json.dumps({"requireLsp":True, "maxCorrections":0, "protectedPaths":["src/tests.rs"], "checks":[
        {"name":"lib compiles","type":"functional","scope":[FILE],"argv":["cargo","test","--lib","--offline"]}]}))
    return source, {**env,"DL_ENGINEERING_POLICY":str(policy)}


def tool_payload(request):
    for message in reversed(request["messages"]):
        if message["role"]!="tool":
            continue
        value=message["content"]
        if isinstance(value,list):
            value="".join(row.get("text","") for row in value if isinstance(row,dict))
        try:
            result=json.loads(value)
            if isinstance(result,dict) and result.get("receipt"):
                return json.loads(Path(result["receipt"]).read_bytes())
        except (ValueError,TypeError,OSError):
            pass
        break


def rust_verdict(root, server):
    source, env = cargo_project(root, server)
    phase="broken"
    error_version=None
    clean_source=None
    attempts=0

    def steps(index,request):
        nonlocal phase,error_version,clean_source,attempts
        if index==0:
            return write(FILE,BROKEN)
        if index==1:
            return "lsp",{"action":"diagnostics","file":FILE,"timeout":20}
        evidence=tool_payload(request)
        if evidence:
            check=next((row for row in evidence["checks"] if row["name"]=="lsp "+FILE),None)
            proof=(check or {}).get("freshness",{})
            if phase=="broken" and check and check["status"]=="FAIL" and proof.get("reportKind")=="full":
                assert "mismatched types" in check["output"] or "E0308" in check["output"],check
                error_version=proof["documentVersion"]
                phase="clean"
                attempts=0
                return write(FILE,CLEAN)
            if phase=="clean" and check and check["status"] in {"PASS","WARNING"}:
                assert proof.get("documentVersion",0)>error_version,check
                assert proof["workspace"]==str(source.resolve()),check
                assert proof["uri"]==(source/FILE).as_uri(),check
                clean_source=evidence["source"]
                phase="stale"
                return write(FILE,BROKEN)
            if phase=="stale" and check and check["status"]=="FAIL" and proof.get("reportKind")=="full":
                assert evidence["source"]!=clean_source
                phase="final"
                return write(FILE,CLEAN)
            if phase=="final" and check and check["status"] in {"PASS","WARNING"} and evidence["status"]=="PASS":
                phase="done"
                return None
        if evidence:
            print("Rust freshness phase",phase,check,flush=True)
        attempts+=1
        if attempts>=8:
            print("Rust freshness acceptance exhausted",phase,flush=True)
            return None
        return "deadlion_verify",{}

    report=trial(source,env,server,steps,"VERIFIED",None,seconds=180)
    assert phase=="done",phase
    check=next(row for row in report["checks"] if row["name"]=="lsp "+FILE)
    assert check["status"] in {"PASS","WARNING"} and check["freshness"]["reportKind"]=="full",check
    print("PASSED native Rust error, clean pull, stale edit and corrected pull in one OMP session",flush=True)


if __name__=="__main__":
    with HTTPServer(("127.0.0.1",0),Transport) as transport:
        threading.Thread(target=transport.serve_forever,daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="deadlion-rust-") as directory:
            rust_verdict(Path(directory),transport)
