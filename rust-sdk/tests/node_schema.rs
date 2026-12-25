use alloy_transport::mock::Asserter;
use pod_sdk::network::PodNetwork;
use pod_sdk::provider::{
    alloy_provider::{ProviderBuilder, RootProvider},
    PodProvider,
};

fn provider(asserter: Asserter) -> PodProvider {
    let inner: RootProvider<PodNetwork> =
        ProviderBuilder::<_, _, PodNetwork>::default().connect_mocked_client(asserter);
    PodProvider::new(inner)
}

#[tokio::test]
async fn get_committee_decodes_documented_node_response() {
    let asserter = Asserter::new();
    // CommitteeResponse example from doc/api-reference/json-rpc/openapi.yaml
    asserter.push_success(&serde_json::json!({
        "validators": [[0, "02a1633cafcc01ebfb6d78e39f687a1f0995c62fc95f51ead10a02ee0be551b5dc"]],
        "n": 1,
        "n_minus_3f": 1,
        "n_minus_f": 1
    }));

    let committee = provider(asserter)
        .get_committee()
        .await
        .expect("get_committee should decode documented CommitteeResponse");

    assert_eq!(committee.size(), 1);
    assert_eq!(committee.quorum_size, 1);
    assert_eq!(committee.fault_tolerance(), 0);
}

#[tokio::test]
async fn get_verifiable_logs_decodes_documented_node_response() {
    let asserter = Asserter::new();
    // Entry shaped like the `Log` schema that `eth_getLogs` documents in openapi.yaml.
    asserter.push_success(&serde_json::json!([{
        "address": "0x50d0000000000000000000000000000000000002",
        "topics": ["0x71a5674c44b823bc0df08201dfeb2e8bdf698cd684fd2bbaa79adcf2c99fc186"],
        "data": "0x",
        "blockHash": null,
        "blockNumber": null,
        "transactionIndex": null,
        "transactionHash": "0x63dfbb7b3294d3d9aedb9bd1a306ec40156d0da1c374b2348f60c57186704fcd",
        "logIndex": "0x0",
        "removed": false
    }]));

    let filter = pod_sdk::rpc::filter::LogFilter::default();
    let logs = provider(asserter)
        .get_verifiable_logs(&filter)
        .await
        .expect("get_verifiable_logs should decode documented eth_getLogs response");

    assert_eq!(logs.len(), 1);
    assert_eq!(
        logs[0].address(),
        "0x50d0000000000000000000000000000000000002"
            .parse::<pod_sdk::Address>()
            .unwrap()
    );
    assert_eq!(logs[0].log_index, Some(0));
    assert!(logs[0].pod_metadata.is_none());
}
