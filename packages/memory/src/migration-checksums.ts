/**
 * Earlier checksums of migration files whose comments were reworded after they
 * shipped (release 0.4.0). The SQL itself is byte-for-byte the same, only `--`
 * comment lines changed, so a database migrated with the earlier text is in the
 * same state. Without this list such a database refused to start
 * (`migration_changed`). Never add an entry for a change to the SQL itself.
 */
export const PREVIOUS_MIGRATION_CHECKSUMS: ReadonlyMap<number, readonly string[]> = new Map([
  [1, ['267ac4c958214ffae3602a3ee77fbf751ee5eba1c5b7bc1bdd64dee252ce1f28']],
  [2, ['6536c321a55abcc7fa984ea69d089f02cc51a260ad0a32663db136251569ee82']],
  [3, ['57c6996a895d0d659b07ad063d8e4817af858dda9eba9e78500dfbb52899eb0f']],
  [4, ['a1fba6e126f009d000a96564bbafd37fd36c6c4d95b564770135e87bba5bd5f5']],
  [5, ['80e8e0b3e4285fb4ef075d3f3f1bc67e45bbfce38a5c772d0517f49da5c986f3']],
  [6, ['9ab1567ae16a0aa884de95cd15311bd51b098b718a6aad007531e64adddf9447']],
  [7, ['67e75ef44935178991a6201652bb20b40c7d7a8ed962e5c026dbeb429b691d76']],
  [8, ['0220020f934155294992ec4523e8b3b2d2d8bd6a186d5a356cbe4fca0a24b9ff']],
  [9, ['87458c3660c46b7ee79c9163ccbd21f1fd46c0f13687cc32e8f67744fd03251a']],
  [10, ['a45b3d256b0b0f44e76557bb88b80d925666662fc39067860f935696900a4668']],
  [11, ['db5876fd758b8e40bc1ecf120942e624037a58fcbf32490b5965beac2a26689f']],
  [12, ['5bece7d395b8271467d3c642525c7672ee599602592569622fa1a1baa097e321']],
  [13, ['5275542bcebdb881d3defbb373fd9847a98abc36b3abbc34097e76965b89d92b']],
]);
