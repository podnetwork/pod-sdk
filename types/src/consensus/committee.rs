use super::{Attestation, Certificate};
use crate::cryptography::hash::{Hash, Hashable};
use alloy_primitives::{Address, Signature};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, thiserror::Error)]
pub enum CommitteeError {
    #[error("verification failed due to insufficient quorum ({got} < {required})")]
    InsufficientQuorum { got: usize, required: usize },
    #[error("validator {0} not in committee")]
    ValidatorNotInCommittee(Address),
    #[error(transparent)]
    SignatureError(#[from] alloy_primitives::SignatureError),
}

/// Wire representation of `pod_getCommittee` returned by a pod node.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitteeResponse {
    pub validators: Vec<(u64, secp256k1::PublicKey)>,
    pub n: usize,
    pub n_minus_3f: usize,
    pub n_minus_f: usize,
}

/// Derive the Ethereum [`Address`] corresponding to a secp256k1 public key.
pub fn public_key_to_address(public_key: &secp256k1::PublicKey) -> Address {
    let uncompressed = public_key.serialize_uncompressed();
    Address::from_raw_public_key(&uncompressed[1..])
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Committee {
    pub validators: BTreeSet<Address>,
    pub quorum_size: usize,
}

#[derive(Deserialize)]
struct CommitteeInternal {
    validators: BTreeSet<Address>,
    quorum_size: usize,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum CommitteeWire {
    Internal(CommitteeInternal),
    Node(CommitteeResponse),
}

impl TryFrom<CommitteeResponse> for Committee {
    type Error = String;

    fn try_from(response: CommitteeResponse) -> Result<Self, Self::Error> {
        let validators: BTreeSet<Address> = response
            .validators
            .iter()
            .map(|(_, public_key)| public_key_to_address(public_key))
            .collect();

        if response.n_minus_f > validators.len() {
            return Err(format!(
                "quorum threshold n_minus_f ({}) exceeds unique validator count ({})",
                response.n_minus_f,
                validators.len()
            ));
        }

        Ok(Committee {
            validators,
            quorum_size: response.n_minus_f,
        })
    }
}

impl<'de> Deserialize<'de> for Committee {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        if !deserializer.is_human_readable() {
            let internal = CommitteeInternal::deserialize(deserializer)?;
            return Ok(Committee {
                validators: internal.validators,
                quorum_size: internal.quorum_size,
            });
        }

        match CommitteeWire::deserialize(deserializer)? {
            CommitteeWire::Internal(internal) => Ok(Committee {
                validators: internal.validators,
                quorum_size: internal.quorum_size,
            }),
            CommitteeWire::Node(response) => {
                Committee::try_from(response).map_err(serde::de::Error::custom)
            }
        }
    }
}

impl Committee {
    pub fn new(validators: impl IntoIterator<Item = Address>, quorum_size: usize) -> Self {
        let validator_set = validators.into_iter().collect();
        Committee {
            validators: validator_set,
            quorum_size,
        }
    }

    pub fn size(&self) -> usize {
        self.validators.len()
    }

    pub fn fault_tolerance(&self) -> usize {
        self.size() - self.quorum_size
    }

    pub fn f_plus_one(&self) -> usize {
        self.fault_tolerance() + 1
    }

    pub fn is_in_committee(&self, address: &Address) -> bool {
        self.validators.contains(address)
    }

    pub fn verify_attestation<T: Hashable>(
        &self,
        attestation: &Attestation<T>,
    ) -> Result<bool, CommitteeError> {
        if !self.is_in_committee(&attestation.public_key) {
            return Err(CommitteeError::ValidatorNotInCommittee(
                attestation.public_key,
            ));
        }

        let signer = attestation
            .signature
            .recover_address_from_prehash(&attestation.attested.hash_custom())?;
        Ok(signer == attestation.public_key)
    }

    // utility function that does aggregate verification over an arbitrary hash
    pub fn verify_aggregate_attestation(
        &self,
        digest: Hash,
        signatures: &Vec<Signature>,
    ) -> Result<(), CommitteeError> {
        if signatures.len() < self.quorum_size {
            return Err(CommitteeError::InsufficientQuorum {
                got: signatures.len(),
                required: self.quorum_size,
            });
        }

        let mut recovered_signers = BTreeSet::new();

        // Recover and validate each signature
        for sig in signatures {
            let recovered_address = match sig.recover_address_from_prehash(&digest) {
                Ok(addr) => addr,
                Err(e) => {
                    tracing::debug!("failed to recover address from signature: {e}");
                    continue;
                }
            };

            // Skip if signer not in committee (treat as invalid signature)
            if !self.is_in_committee(&recovered_address) {
                continue;
            }

            recovered_signers.insert(recovered_address);
        }

        // Verify we have enough unique valid signatures from committee members
        if recovered_signers.len() < self.quorum_size {
            return Err(CommitteeError::InsufficientQuorum {
                got: recovered_signers.len(),
                required: self.quorum_size,
            });
        }

        Ok(())
    }

    pub fn verify_certificate<C: Hashable>(
        &self,
        certificate: &Certificate<C>,
    ) -> Result<(), CommitteeError> {
        self.verify_aggregate_attestation(
            certificate.certified.hash_custom(),
            &certificate.signatures,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    #[test]
    fn deserialize_node_committee_response_single_validator() {
        let pk_hex = "02a1633cafcc01ebfb6d78e39f687a1f0995c62fc95f51ead10a02ee0be551b5dc";
        let payload = serde_json::json!({
            "validators": [[0, pk_hex]],
            "n": 1,
            "n_minus_3f": 1,
            "n_minus_f": 1
        });

        let committee: Committee = serde_json::from_value(payload).unwrap();
        let pk = secp256k1::PublicKey::from_str(pk_hex).unwrap();
        let expected_addr = public_key_to_address(&pk);

        assert_eq!(committee.size(), 1);
        assert_eq!(committee.quorum_size, 1);
        assert_eq!(committee.fault_tolerance(), 0);
        assert_eq!(committee.f_plus_one(), 1);
        assert!(committee.is_in_committee(&expected_addr));
    }

    #[test]
    fn deserialize_node_committee_response_multi_validator() {
        let secp = secp256k1::Secp256k1::new();
        let secret_bytes: [[u8; 32]; 4] = [[1u8; 32], [2u8; 32], [3u8; 32], [4u8; 32]];
        let mut pairs = Vec::new();
        let mut expected_addrs = BTreeSet::new();

        for (idx, bytes) in secret_bytes.iter().enumerate() {
            let sk = secp256k1::SecretKey::from_byte_array(*bytes).unwrap();
            let pk = secp256k1::PublicKey::from_secret_key(&secp, &sk);
            expected_addrs.insert(public_key_to_address(&pk));
            pairs.push(serde_json::json!([idx as u64, pk.to_string()]));
        }

        let payload = serde_json::json!({
            "validators": pairs,
            "n": 4,
            "n_minus_3f": 1,
            "n_minus_f": 3
        });

        let committee: Committee = serde_json::from_value(payload).unwrap();
        assert_eq!(committee.validators, expected_addrs);
        assert_eq!(committee.size(), 4);
        assert_eq!(committee.quorum_size, 3);
        assert_eq!(committee.fault_tolerance(), 1);
        assert_eq!(committee.f_plus_one(), 2);
    }

    #[test]
    fn reject_node_committee_response_with_quorum_exceeding_validators() {
        let pk_hex = "02a1633cafcc01ebfb6d78e39f687a1f0995c62fc95f51ead10a02ee0be551b5dc";
        let payload = serde_json::json!({
            "validators": [[0, pk_hex]],
            "n": 1,
            "n_minus_3f": 1,
            "n_minus_f": 2
        });

        let err = serde_json::from_value::<Committee>(payload).unwrap_err();
        assert!(err.to_string().contains("n_minus_f"));
    }

    #[test]
    fn internal_json_and_bincode_roundtrip_preserved() {
        let addr1: Address = "0x1111111111111111111111111111111111111111"
            .parse()
            .unwrap();
        let addr2: Address = "0x2222222222222222222222222222222222222222"
            .parse()
            .unwrap();
        let committee = Committee::new([addr1, addr2], 2);

        let json = serde_json::to_string(&committee).unwrap();
        let decoded_json: Committee = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded_json, committee);

        let encoded =
            bincode::serde::encode_to_vec(&committee, bincode::config::standard()).unwrap();
        let (decoded_bin, _): (Committee, _) =
            bincode::serde::decode_from_slice(&encoded, bincode::config::standard()).unwrap();
        assert_eq!(decoded_bin, committee);
    }
}
