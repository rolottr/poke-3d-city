// One diagonal street. The old parallel east/west streets are retired below
// Union Square; the remaining avenues meet Market at real junctions.
// Market starts at avenue 124, south of the Old Mint, and ends at avenue 224.
export const MARKET=[[127,244],[225,214]];
export const MARKET_CROSSINGS=[
  // Avenues 124, 148 and 204 continue south of Market. Market starts at
  // avenue 124 and ends at avenue 224. Avenue 100 ends at the street at z 220.
  ...[148,204].map(x=>({x0:x,x1:x+6,z0:194,z1:256})),{x0:100,x1:106,z0:194,z1:226},
  {x0:124,x1:130,z0:194,z1:251},{x0:224,x1:230,z0:194,z1:216},
  {x0:98,x1:232,z0:200,z1:204},
  // The street at z 220 meets Market at avenues 100-148 and 204; east of
  // avenue 204 Market has its south pavement, not an asphalt wedge.
  {x0:98,x1:156,z0:220,z1:226},{x0:198,x1:210,z0:220,z1:226},
];
