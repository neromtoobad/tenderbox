// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// QoreChain precompiles on qorechain-diana.
interface IQorePQC {
    /// ML-DSA-87 (FIPS 204): 2592-byte public key, 4627-byte signature.
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external view returns (bool valid);

    /// The ML-DSA-87 key an account registered on chain.
    function pqcKeyStatus(address account)
        external view returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven);
}

/// @title TenderBook
/// @notice The tender box for sealed procurement on QoreChain.
///
/// A business opens a tender and locks the deposit it is willing to pay the
/// winner. Suppliers seal their quotes off chain with ML-KEM-1024 (QoreSeal) to
/// the buyer's registered key, then commit the envelope's hash here, signed with
/// their own ML-DSA-87 key. This contract checks that signature against the key
/// the supplier registered on chain, so nobody (the buyer agent that relays the
/// commit included) can forge or swap a quote. After the deadline no quote can
/// be added or changed.
///
/// Only the tender's owner account can award, and only after the deadline, only
/// to a supplier that committed a signed quote in time, and for at most the
/// deposit locked at opening. The owner's AI buyer agent acts through a linked
/// key whose on-chain spending rule allows exactly one call: `award` here.
contract TenderBook {
    IQorePQC internal constant PQC_VERIFY = IQorePQC(0x0000000000000000000000000000000000000a01);
    IQorePQC internal constant PQC_KEYS = IQorePQC(0x0000000000000000000000000000000000000a02);

    struct Tender {
        address owner;
        uint64 deadline;
        bool settled;
        uint128 escrow;
        bytes32 specHash;
        address winner;
        uint128 paid;
        bytes32 reportHash;
    }

    mapping(bytes32 => Tender) public tenders;
    /// tenderId => supplier => hash of the sealed quote envelope.
    mapping(bytes32 => mapping(address => bytes32)) public quoteOf;
    mapping(bytes32 => address[]) internal bidders;

    event TenderOpened(bytes32 indexed id, address indexed owner, bytes32 specHash, uint64 deadline, uint256 escrow);
    event QuoteCommitted(bytes32 indexed id, address indexed supplier, bytes32 envelopeHash, address relayer);
    event TenderAwarded(bytes32 indexed id, address indexed supplier, uint256 deposit, uint256 refund, bytes32 reportHash);
    event TenderCancelled(bytes32 indexed id, uint256 refund);

    error TenderExists();
    error NoEscrow();
    error DeadlineInPast();
    error UnknownTender();
    error TenderClosed();
    error TenderStillOpen();
    error AlreadyCommitted();
    error SupplierKeyNotRegistered();
    error SupplierKeyNotProven();
    error BadQuoteSignature();
    error NotOwner();
    error AlreadySettled();
    error NotABidder();
    error OverEscrow();
    error TransferFailed();

    bool private locked;

    modifier nonReentrant() {
        require(!locked, "reentrant");
        locked = true;
        _;
        locked = false;
    }

    /// The business opens a tender and locks the most it will pay as a deposit.
    function open(bytes32 id, bytes32 specHash, uint64 deadline) external payable {
        if (tenders[id].owner != address(0)) revert TenderExists();
        if (msg.value == 0 || msg.value > type(uint128).max) revert NoEscrow();
        if (deadline <= block.timestamp) revert DeadlineInPast();
        tenders[id] = Tender({
            owner: msg.sender,
            deadline: deadline,
            settled: false,
            escrow: uint128(msg.value),
            specHash: specHash,
            winner: address(0),
            paid: 0,
            reportHash: bytes32(0)
        });
        emit TenderOpened(id, msg.sender, specHash, deadline, msg.value);
    }

    /// The exact bytes a supplier signs with ML-DSA-87 to commit a sealed quote.
    function quoteMessage(bytes32 id, address supplier, bytes32 envelopeHash) public view returns (bytes memory) {
        return abi.encodePacked("Tenderbox:quote:v1", block.chainid, address(this), id, supplier, envelopeHash);
    }

    /// Commit a sealed quote. Anyone may relay it: what authorises it is the
    /// supplier's ML-DSA-87 signature, checked against the supplier's key on chain.
    function commitQuote(bytes32 id, address supplier, bytes32 envelopeHash, bytes calldata mldsaSignature) external {
        Tender storage t = tenders[id];
        if (t.owner == address(0)) revert UnknownTender();
        if (block.timestamp >= t.deadline || t.settled) revert TenderClosed();
        if (quoteOf[id][supplier] != bytes32(0)) revert AlreadyCommitted();

        (bool registered,, bytes memory pubkey, bool proven) = PQC_KEYS.pqcKeyStatus(supplier);
        if (!registered || pubkey.length == 0) revert SupplierKeyNotRegistered();
        if (!proven) revert SupplierKeyNotProven();
        if (!PQC_VERIFY.pqcVerify(pubkey, mldsaSignature, quoteMessage(id, supplier, envelopeHash))) {
            revert BadQuoteSignature();
        }

        quoteOf[id][supplier] = envelopeHash;
        bidders[id].push(supplier);
        emit QuoteCommitted(id, supplier, envelopeHash, msg.sender);
    }

    /// Award the tender: pay the winner's deposit from escrow and refund the rest
    /// to the owner. reportHash commits to the buyer agent's published evaluation.
    function award(bytes32 id, address payable supplier, uint256 deposit, bytes32 reportHash) external nonReentrant {
        Tender storage t = tenders[id];
        if (t.owner == address(0)) revert UnknownTender();
        if (msg.sender != t.owner) revert NotOwner();
        if (block.timestamp < t.deadline) revert TenderStillOpen();
        if (t.settled) revert AlreadySettled();
        if (quoteOf[id][supplier] == bytes32(0)) revert NotABidder();
        if (deposit > t.escrow) revert OverEscrow();

        uint256 refund = t.escrow - deposit;
        t.settled = true;
        t.winner = supplier;
        t.paid = uint128(deposit);
        t.reportHash = reportHash;
        emit TenderAwarded(id, supplier, deposit, refund, reportHash);

        if (deposit > 0) {
            (bool ok,) = supplier.call{value: deposit}("");
            if (!ok) revert TransferFailed();
        }
        if (refund > 0) {
            (bool ok2,) = payable(t.owner).call{value: refund}("");
            if (!ok2) revert TransferFailed();
        }
    }

    /// After the deadline the owner may close a tender without a winner.
    function cancel(bytes32 id) external nonReentrant {
        Tender storage t = tenders[id];
        if (t.owner == address(0)) revert UnknownTender();
        if (msg.sender != t.owner) revert NotOwner();
        if (block.timestamp < t.deadline) revert TenderStillOpen();
        if (t.settled) revert AlreadySettled();
        uint256 refund = t.escrow;
        t.settled = true;
        emit TenderCancelled(id, refund);
        (bool ok,) = payable(t.owner).call{value: refund}("");
        if (!ok) revert TransferFailed();
    }

    function biddersOf(bytes32 id) external view returns (address[] memory) {
        return bidders[id];
    }
}
