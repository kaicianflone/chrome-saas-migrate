/**
 * browse-tree.ts — compressed Amazon Home & Kitchen taxonomy for
 * haikuClassifier.
 *
 * This is a hand-curated subset of Amazon's actual category tree,
 * compressed to stay well under the classifier's 8k-token budget so
 * prompt caching is cheap. It covers the subcategories that real
 * Shopify housewares / décor / kitchenware merchants put products into.
 *
 * The classifier is instructed to return paths that exactly match
 * entries here. When we find a common SKU pattern that isn't covered
 * (e.g., "Silicone baby teething toys — is that Home?"), the eval
 * surfaces it as a severe_miss and we extend the tree rather than
 * patching with rules.
 *
 * TODO(v0.2): regenerate from Amazon's browse-node API against the
 * live store, rather than this static list.
 */
export const HOME_BROWSE_TREE = `Home & Kitchen
  Kitchen & Dining
    Cookware
      Pots & Pans
      Skillets
      Dutch Ovens
      Stock Pots
      Saucepans
      Cookware Sets
      Woks & Stir-Fry Pans
      Griddles & Grill Pans
      Roasting Pans
      Pressure Cookers
    Bakeware
      Baking Sheets
      Baking Pans
      Cake Pans
      Muffin Pans
      Loaf Pans
      Pie Pans
      Cookie Sheets
      Silicone Bakeware
      Baking Mats
    Drinkware
      Mugs
      Coffee Mugs
      Tea Cups
      Glasses
      Tumblers
      Water Bottles
      Insulated Bottles
      Wine Glasses
      Beer Glasses
      Shot Glasses
      Travel Mugs
    Cutlery
      Knife Sets
      Chef Knives
      Paring Knives
      Bread Knives
      Steak Knives
      Knife Blocks & Sharpeners
    Flatware
      Flatware Sets
      Forks
      Spoons
      Knives
      Serving Utensils
    Dinnerware
      Dinnerware Sets
      Plates
      Bowls
      Serving Platters
      Salad Bowls
      Mixing Bowls
    Kitchen Utensils & Gadgets
      Spatulas
      Tongs
      Whisks
      Ladles
      Measuring Cups & Spoons
      Graters
      Peelers
      Can Openers
      Cutting Boards
      Kitchen Shears
      Colanders & Strainers
    Small Appliances
      Coffee Makers
      Espresso Machines
      Electric Kettles
      Blenders
      Food Processors
      Stand Mixers
      Hand Mixers
      Toasters
      Toaster Ovens
      Air Fryers
      Slow Cookers
      Rice Cookers
      Waffle Makers
      Juicers
    Food Storage
      Food Storage Containers
      Glass Storage Containers
      Lunch Boxes
      Bento Boxes
      Water Pitchers
      Canisters
      Vacuum Sealers
    Dining & Entertaining
      Serving Trays
      Cheese Boards
      Pitchers
      Decanters
      Table Linens
      Tablecloths
      Placemats
      Napkins
      Coasters
      Napkin Rings
    Kitchen Storage & Organization
      Pot Racks
      Spice Racks
      Utensil Holders
      Kitchen Drawer Organizers
      Pantry Organizers
      Produce Baskets
    Specialty Cookware
      Fondue Sets
      Raclettes
      Pizza Stones
      Crepe Pans
      Tagines
  Bedding
    Sheets & Pillowcases
      Flat Sheets
      Fitted Sheets
      Pillowcases
      Sheet Sets
    Pillows
      Bed Pillows
      Decorative Pillows
      Throw Pillows
      Pillow Cases
      Pillow Shams
    Comforters & Duvets
      Comforters
      Comforter Sets
      Duvet Covers
      Duvet Inserts
    Blankets & Throws
      Blankets
      Throws
      Weighted Blankets
      Electric Blankets
      Quilts
    Mattress Toppers
      Memory Foam Toppers
      Down Toppers
      Cooling Toppers
    Bed Skirts
  Bath
    Towels
      Bath Towels
      Hand Towels
      Washcloths
      Beach Towels
      Towel Sets
    Bathroom Rugs & Mats
      Bath Mats
      Bath Rugs
      Bathroom Rug Sets
    Shower Curtains
      Shower Curtain Sets
      Shower Curtain Liners
      Shower Curtain Hooks
    Bath Accessories
      Soap Dishes
      Soap Dispensers
      Toothbrush Holders
      Tumblers
      Toilet Brushes
      Trash Cans
    Bathroom Storage
      Over-the-Toilet Storage
      Bathroom Shelves
      Hampers
  Home Décor
    Wall Art
      Paintings
      Prints & Posters
      Canvas Art
      Metal Wall Art
      Wooden Wall Art
      Wall Decals
    Candles & Holders
      Candles
      Scented Candles
      Candle Holders
      Lanterns
      Votive Holders
    Vases & Vessels
      Vases
      Bowls & Decorative Bowls
      Urns
    Picture Frames
      Single Frames
      Multi-Photo Frames
      Collage Frames
    Mirrors
      Wall Mirrors
      Decorative Mirrors
      Floor Mirrors
    Clocks
      Wall Clocks
      Desk Clocks
      Mantel Clocks
    Rugs
      Area Rugs
      Accent Rugs
      Runners
      Outdoor Rugs
      Doormats
    Throw Pillows & Covers
    Curtains & Window Treatments
      Curtains & Drapes
      Sheer Curtains
      Curtain Rods
      Blinds & Shades
    Decorative Objects
      Figurines
      Decorative Trays
      Bookends
      Sculptures
    Seasonal & Holiday Décor
      Christmas Decorations
      Halloween Decorations
      Easter Decorations
      Thanksgiving Decorations
    Artificial Plants & Flowers
    Signs & Plaques
  Furniture
    Living Room Furniture
      Sofas & Couches
      Accent Chairs
      Coffee Tables
      End Tables
      TV Stands
      Bookshelves
    Bedroom Furniture
      Beds & Bed Frames
      Nightstands
      Dressers
      Benches
    Dining Room Furniture
      Dining Tables
      Dining Chairs
      Bar Stools
      Buffets & Sideboards
    Office Furniture
      Desks
      Office Chairs
      Filing Cabinets
    Outdoor Furniture
      Patio Sets
      Outdoor Chairs
      Outdoor Tables
      Umbrellas
  Storage & Organization
    Closet Storage
      Closet Organizers
      Hangers
      Shoe Racks
    Decorative Storage
      Storage Baskets
      Storage Bins
      Decorative Boxes
    Laundry Storage
      Laundry Hampers
      Laundry Baskets
      Laundry Bags
    Entryway Storage
      Coat Racks
      Key Holders
      Shoe Organizers
  Household Supplies
    Cleaning Tools
      Brooms & Dustpans
      Mops
      Dusters
      Sponges & Scouring Pads
      Cleaning Brushes
      Squeegees
    Laundry Supplies
      Drying Racks
      Ironing Boards
      Laundry Detergent Dispensers
      Lint Rollers
    Trash & Recycling
      Trash Cans
      Recycling Bins
      Compost Bins
    Air Quality
      Air Fresheners
      Reed Diffusers
      Essential Oil Diffusers
  Event & Party Supplies
    Disposable Tableware
      Paper Plates
      Paper Napkins
      Plastic Cutlery
    Decorations
      Balloons
      Banners
      Party Favors
  Home Fragrance
    Diffusers
    Incense
    Room Sprays
    Potpourri
  Outdoor & Garden Décor
    Garden Statues
    Wind Chimes
    Bird Feeders
    Planters & Plant Pots
    Garden Stakes
`;
