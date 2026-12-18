import contextlib
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import types

# Test the actual embedded workflow code, without running any network calls.
workflow_path = Path(__file__).resolve().parents[1] / ".github/workflows/abf-staging-credential-check.yml"
workflow = json.loads(workflow_path.read_text())
shell = workflow["jobs"]["scope-check"]["steps"][0]["run"]
source = shell.split("<<'ABF_SCOPE_CHECK_PY'\n", 1)[1].removesuffix("ABF_SCOPE_CHECK_PY\n")
probe = types.ModuleType("abf_scope_probe")
exec(compile(source, str(workflow_path), "exec"), probe.__dict__)

FIXTURES = {
    probe.STAGE + "/deployments": {"deployments":[{"versions":[{"version_id":probe.BASELINE,"percentage":100}]}]},
    probe.STAGE + "/versions": {"items":[{"id":probe.BASELINE}]},
    probe.STAGE + "/schedules": {"schedules":[]},
    probe.STAGE + "/subdomain": {"enabled":True,"previews_enabled":False},
    probe.STAGE + "/versions/" + probe.BASELINE: {"id":probe.BASELINE,"metadata":{"has_preview":False}},
}

class Tests(unittest.TestCase):
    def run_fake(self, overrides=None):
        calls, logs = [], []
        def read(path, body_needed):
            calls.append((path,body_needed))
            if path in (overrides or {}):
                return overrides[path]
            return (200,FIXTURES[path]) if path in FIXTURES else (403,None)
        return probe.probe(read, lambda name,status:logs.append((name,status))),calls,logs
    def test_success(self):
        passed,calls,logs=self.run_fake()
        self.assertTrue(passed)
        self.assertEqual(calls,[(p,True) for _,p in probe.READS]+[(p,False) for _,p in probe.DENIALS])
        self.assertNotIn(probe.BASELINE,str(logs))
    def test_auth_failure(self):
        passed,calls,_=self.run_fake({probe.READS[0][1]:(401,None)})
        self.assertFalse(passed);self.assertEqual(len(calls),1)
    def test_broad_access(self):
        passed,calls,_=self.run_fake({probe.DENIALS[0][1]:(200,{"sensitive":"must not log"})})
        self.assertFalse(passed);self.assertEqual(len(calls),6)
    def test_not_found_is_inconclusive(self):
        self.assertFalse(self.run_fake({probe.DENIALS[0][1]:(404,None)})[0])
    def test_redirect_is_not_success_or_denial(self):
        self.assertFalse(self.run_fake({probe.DENIALS[0][1]:(302,None)})[0])
    def test_drift(self):
        self.assertFalse(self.run_fake({probe.READS[1][1]:(200,{"items":[{"id":"changed"}]})})[0])
    def test_cron_enabled(self):
        self.assertFalse(self.run_fake({probe.READS[2][1]:(200,{"schedules":[{}]})})[0])
    def test_missing_token_or_open_gate_stops_before_network(self):
        with patch.dict(probe.os.environ,{"STAGING_TOKEN":"","RELEASE_ENABLED":"false","REVIEW":""},clear=True):
            with patch.object(probe,"make_reader",side_effect=AssertionError("network")):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(probe.main(),1)
        with patch.dict(probe.os.environ,{"STAGING_TOKEN":"dummy","RELEASE_ENABLED":"true","REVIEW":""},clear=True):
            with patch.object(probe,"make_reader",side_effect=AssertionError("network")):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(probe.main(),1)
    def test_no_redirect_and_fixed_paths(self):
        self.assertIsNone(probe.NoRedirect().redirect_request(None,None,None,None,None,None))
        reader=probe.make_reader("dummy")
        with self.assertRaises(ValueError): reader("/some/other/path",True)
    def test_workflow_code_matches_tested_probe(self):
        wf = workflow
        self.assertEqual(wf["permissions"], {})
        self.assertEqual(list(wf["on"]), ["workflow_dispatch"])
        self.assertEqual(wf["jobs"]["scope-check"]["environment"], "abf-api-staging-release")
        self.assertEqual(len(wf["jobs"]["scope-check"]["steps"]), 1)
        self.assertIn("github.ref == 'refs/heads/main'", wf["jobs"]["scope-check"]["if"])
        self.assertNotIn("POST", source)
        self.assertNotIn("PATCH", source)

if __name__=="__main__": unittest.main(verbosity=2)
