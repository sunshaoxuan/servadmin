import json

import pytest

from app.db import connect, init_db
from app.mesh import record_mesh_cycle


@pytest.fixture
def registry(tmp_path):
    conn = connect(tmp_path / "mesh.sqlite3")
    init_db(conn)
    for name in ("sakura", "peer"):
        conn.execute(
            "insert into servers(name,hostname,login_user,heartbeat_enabled) "
            "values (?,?,'root',1)", (name, name + ".example"),
        )
    conn.commit()
    yield conn, [{"id": 1}, {"id": 2}]
    conn.close()


def payload(sequence, observed, incarnation=10, seen_by=None):
    return {"node_id": "1", "incarnation": incarnation, "sequence": sequence,
            "observed_at": observed, "seen_by": ["1", "2"] if seen_by is None else seen_by,
            "app_score": 100.0}


def cycle(registry, record, now, source="2"):
    conn, servers = registry
    report = {"node": {"node_name": "peer"}, "records": [record] if record else []}
    result = record_mesh_cycle(conn, servers, {source: report}, sampled_at=now)
    row = conn.execute(
        "select * from mesh_health_samples where server_id=1 order by sampled_at desc limit 1"
    ).fetchone()
    return next(x for x in result if x["server_id"] == 1), json.loads(row["details_json"])


def test_real_sakura_source_subset_regression_keeps_new_version(registry):
    # Same observed times/sequences as the20:52/20:53 production incident.
    cycle(registry, payload(27152, 1793825561), 1793825563, source="13")
    status, details = cycle(registry, payload(27150, 1793825240), 1793825627, source="5")
    assert details["self"]["sequence"] == 27152
    assert details["observed_at"] == 1793825561
    assert details["heartbeat_age_seconds"] == 66
    assert details["heartbeat_fresh"] is True
    assert details["payload_retained_from_previous_cycle"] is True
    assert details["payload_observed_in_current_cycle"] is False
    assert details["application_observed_in_current_cycle"] is False
    assert status["app_score"] is None
    assert details["source_report_server_id"] == 13
    assert details["current_cycle_source_report_server_id"] == 5
    assert details["source_report_server_ids"] == [5]


@pytest.mark.parametrize("age,score,active", [(299, 100, True), (300, 70, True),
                                              (659, 70, True), (660, 0, False)])
def test_retained_payload_ages_without_refresh_or_historical_app_health(registry, age, score, active):
    cycle(registry, payload(20, 10_000), 10_010)
    cycle(registry, payload(19, 9_900), 10_100)
    status, details = cycle(registry, payload(18, 9_800), 10_000 + age)
    assert details["self"]["sequence"] == 20
    assert details["heartbeat_age_seconds"] == age
    assert details["payload_last_received_at"] == 10_010
    assert status["network_score"] == score
    assert status["direct_ok"] is active
    assert status["app_score"] is None


def test_newer_unconfirmed_or_unhealthy_payload_is_not_hidden(registry):
    cycle(registry, payload(20, 10_000), 10_010)
    status, details = cycle(registry, payload(21, 10_060, seen_by=["1"]), 10_070)
    assert details["self"]["sequence"] == 21
    assert not details["payload_retained_from_previous_cycle"]
    assert status["network_score"] == 0
    assert status["app_score"] is None
    bad = payload(22, 10_120)
    bad["app_score"] = 0
    status, details = cycle(registry, bad, 10_130)
    assert status["app_score"] == 0


def test_new_incarnation_and_same_bucket_updates_respect_version(registry):
    cycle(registry, payload(900, 10_000), 10_010)
    _, details = cycle(registry, payload(1, 10_001, incarnation=11), 10_020)
    assert details["self"]["incarnation"] == 11
    assert details["self"]["sequence"] == 1
    _, details = cycle(registry, payload(901, 10_025, incarnation=10), 10_030)
    assert details["self"]["incarnation"] == 11
    assert details["payload_last_received_at"] == 10_020


def test_missing_target_does_not_invent_current_observation(registry):
    cycle(registry, payload(20, 10_000), 10_010)
    status, details = cycle(registry, None, 10_700)
    assert details["self"]["sequence"] == 20
    assert details["current_cycle_source_report_server_id"] is None
    assert not details["payload_observed_in_current_cycle"]
    assert status["network_score"] == 0
    assert status["app_score"] is None


def test_all_source_failure_does_not_add_cached_healthy_sample(registry):
    cycle(registry, payload(20, 10_000), 10_010)
    conn, servers = registry
    count = conn.execute("select count(*) from mesh_health_samples").fetchone()[0]
    assert record_mesh_cycle(conn, servers, {}, {"2": "timeout"}, sampled_at=10_070) == []
    assert conn.execute("select count(*) from mesh_health_samples").fetchone()[0] == count


def test_legacy_payload_observed_time_does_not_regress(registry):
    cycle(registry, payload(0, 10_000, incarnation=0), 10_010)
    _, details = cycle(registry, payload(0, 9_900, incarnation=0), 10_070)
    assert details["observed_at"] == 10_000
    assert details["payload_retained_from_previous_cycle"]
