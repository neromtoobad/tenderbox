// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TenderBook} from "../src/TenderBook.sol";

/// Stand-in for the pqcKeyStatus precompile (0x...0a02): every account in
/// `keys` has a registered, proven key.
contract FakeKeys {
    mapping(address => bytes) public keys;
    mapping(address => bool) public unproven;

    function set(address a, bytes calldata k, bool proven) external {
        keys[a] = k;
        unproven[a] = !proven;
    }

    function pqcKeyStatus(address a) external view returns (bool, uint8, bytes memory, bool) {
        bytes memory k = keys[a];
        return (k.length > 0, 1, k, !unproven[a]);
    }
}

/// Stand-in for pqcVerify (0x...0a01): a "signature" is valid when it equals
/// keccak256(pubkey, message). Logic tests only; the real check runs on chain.
contract FakeVerify {
    function pqcVerify(bytes calldata pubkey, bytes calldata sig, bytes calldata message) external pure returns (bool) {
        return keccak256(sig) == keccak256(abi.encodePacked(keccak256(abi.encodePacked(pubkey, message))));
    }
}

contract TenderBookTest is Test {
    TenderBook book;
    address owner = address(0xB0B);
    address supA = address(0xA1);
    address supB = address(0xB2);
    address stranger = address(0xBAD);
    bytes32 constant ID = keccak256("tender-1");
    bytes keyA = hex"aa01";
    bytes keyB = hex"bb02";

    function setUp() public {
        vm.etch(address(0x0000000000000000000000000000000000000a02), address(new FakeKeys()).code);
        vm.etch(address(0x0000000000000000000000000000000000000a01), address(new FakeVerify()).code);
        FakeKeys(address(0x0000000000000000000000000000000000000a02)).set(supA, keyA, true);
        FakeKeys(address(0x0000000000000000000000000000000000000a02)).set(supB, keyB, true);
        book = new TenderBook();
        vm.deal(owner, 100 ether);
        vm.warp(1_000_000);
    }

    function sign(bytes memory key, address supplier, bytes32 env) internal view returns (bytes memory) {
        bytes memory m = book.quoteMessage(ID, supplier, env);
        return abi.encodePacked(keccak256(abi.encodePacked(key, m)));
    }

    function openTender() internal {
        vm.prank(owner);
        book.open{value: 10 ether}(ID, keccak256("spec"), uint64(block.timestamp + 600));
    }

    function test_openLocksEscrow() public {
        openTender();
        (address o, uint64 d,, uint128 escrow,,,,) = book.tenders(ID);
        assertEq(o, owner);
        assertEq(d, block.timestamp + 600);
        assertEq(escrow, 10 ether);
        assertEq(address(book).balance, 10 ether);
    }

    function test_openTwiceReverts() public {
        openTender();
        vm.prank(owner);
        vm.expectRevert(TenderBook.TenderExists.selector);
        book.open{value: 1 ether}(ID, bytes32(0), uint64(block.timestamp + 10));
    }

    function test_commitWithSupplierSignature() public {
        openTender();
        bytes32 env = keccak256("sealed quote A");
        vm.prank(stranger); // any relayer may submit it
        book.commitQuote(ID, supA, env, sign(keyA, supA, env));
        assertEq(book.quoteOf(ID, supA), env);
        assertEq(book.biddersOf(ID).length, 1);
    }

    function test_forgedSignatureReverts() public {
        openTender();
        bytes32 env = keccak256("sealed quote A");
        // signed with B's key but claimed as A's quote
        bytes memory forged = sign(keyB, supA, env);
        vm.expectRevert(TenderBook.BadQuoteSignature.selector);
        book.commitQuote(ID, supA, env, forged);
    }

    function test_swappedEnvelopeReverts() public {
        openTender();
        bytes32 env = keccak256("sealed quote A");
        bytes memory sig = sign(keyA, supA, env);
        vm.expectRevert(TenderBook.BadQuoteSignature.selector);
        book.commitQuote(ID, supA, keccak256("a different quote"), sig);
    }

    function test_unregisteredSupplierReverts() public {
        openTender();
        vm.expectRevert(TenderBook.SupplierKeyNotRegistered.selector);
        book.commitQuote(ID, stranger, keccak256("x"), hex"00");
    }

    function test_unprovenKeyReverts() public {
        FakeKeys(address(0x0000000000000000000000000000000000000a02)).set(stranger, hex"cc", false);
        openTender();
        vm.expectRevert(TenderBook.SupplierKeyNotProven.selector);
        book.commitQuote(ID, stranger, keccak256("x"), hex"00");
    }

    function test_noCommitAfterDeadline() public {
        openTender();
        vm.warp(block.timestamp + 600);
        bytes32 env = keccak256("late");
        bytes memory sig = sign(keyA, supA, env);
        vm.expectRevert(TenderBook.TenderClosed.selector);
        book.commitQuote(ID, supA, env, sig);
    }

    function test_noSecondCommit() public {
        openTender();
        bytes32 env = keccak256("first");
        book.commitQuote(ID, supA, env, sign(keyA, supA, env));
        bytes32 env2 = keccak256("second");
        bytes memory sig2 = sign(keyA, supA, env2);
        vm.expectRevert(TenderBook.AlreadyCommitted.selector);
        book.commitQuote(ID, supA, env2, sig2);
    }

    function commitBoth() internal {
        openTender();
        bytes32 a = keccak256("A");
        bytes32 b = keccak256("B");
        book.commitQuote(ID, supA, a, sign(keyA, supA, a));
        book.commitQuote(ID, supB, b, sign(keyB, supB, b));
    }

    function test_awardPaysWinnerAndRefundsOwner() public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        uint256 before = owner.balance;
        vm.prank(owner);
        book.award(ID, payable(supB), 4 ether, keccak256("report"));
        assertEq(supB.balance, 4 ether);
        assertEq(owner.balance, before + 6 ether);
        assertEq(address(book).balance, 0);
        (,, bool settled,,, address winner, uint128 paid, bytes32 rep) = book.tenders(ID);
        assertTrue(settled);
        assertEq(winner, supB);
        assertEq(paid, 4 ether);
        assertEq(rep, keccak256("report"));
    }

    function test_awardBeforeDeadlineReverts() public {
        commitBoth();
        vm.prank(owner);
        vm.expectRevert(TenderBook.TenderStillOpen.selector);
        book.award(ID, payable(supA), 1 ether, bytes32(0));
    }

    function test_onlyOwnerAwards() public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        vm.prank(stranger);
        vm.expectRevert(TenderBook.NotOwner.selector);
        book.award(ID, payable(supA), 1 ether, bytes32(0));
    }

    /// The prompt-injection case: the agent is talked into paying someone who never bid.
    function test_cannotAwardNonBidder() public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        vm.prank(owner);
        vm.expectRevert(TenderBook.NotABidder.selector);
        book.award(ID, payable(stranger), 1 ether, bytes32(0));
    }

    /// ...or into paying more than the business locked.
    function test_cannotAwardOverEscrow() public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        vm.prank(owner);
        vm.expectRevert(TenderBook.OverEscrow.selector);
        book.award(ID, payable(supA), 11 ether, bytes32(0));
    }

    function test_cannotAwardTwice() public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        vm.startPrank(owner);
        book.award(ID, payable(supA), 1 ether, bytes32(0));
        vm.expectRevert(TenderBook.AlreadySettled.selector);
        book.award(ID, payable(supB), 1 ether, bytes32(0));
        vm.stopPrank();
    }

    function test_cancelRefundsAll() public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        uint256 before = owner.balance;
        vm.prank(owner);
        book.cancel(ID);
        assertEq(owner.balance, before + 10 ether);
    }

    function testFuzz_depositNeverExceedsEscrow(uint256 deposit) public {
        commitBoth();
        vm.warp(block.timestamp + 600);
        vm.prank(owner);
        if (deposit > 10 ether) {
            vm.expectRevert(TenderBook.OverEscrow.selector);
            book.award(ID, payable(supA), deposit, bytes32(0));
        } else {
            book.award(ID, payable(supA), deposit, bytes32(0));
            assertEq(supA.balance + owner.balance, 100 ether);
        }
    }
}
