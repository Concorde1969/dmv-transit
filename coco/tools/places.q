[out:json][timeout:180];
(
 way["highway"]["name"~"^(West |East |W |E )?Drake Road$"](around:3000,40.552,-105.078);
 way["highway"]["name"~"^(West |East |W |E )?(7th|8th|Seventh|Eighth) Street$"](around:1500,40.395,-105.077);
 way["highway"]["name"~"Railroad Avenue"](around:1500,40.395,-105.077);
 way["highway"]["name"~"^(Coffman Street|Main Street|(East |West )?1st Avenue|(East |West )?First Avenue|Boston Avenue)$"](around:1500,40.160,-105.101);
 way["highway"]["name"~"^(Pearl Parkway|Valmont Road|Junction Place)$"](around:1500,40.024,-105.250);
 way["highway"]["name"~"^(South Street|Short Street|Front Street)$"](around:1200,39.976,-105.131);
 way["highway"]["name"~"116th Avenue"](around:2500,39.908,-105.060);
 way["highway"]["name"~"^(West 88th Avenue|Harlan Street)$"](around:2000,39.855,-105.060);
 way["highway"]["name"~"Titan Road"](around:4000,39.495,-105.045);
 way["highway"]["name"~"^(West |East )?Cimarron Street$"](around:1500,38.830,-104.828);
 nwr["tourism"="museum"]["name"~"Olympic"](around:2000,38.830,-104.828);
 nwr["name"~"Union Depot"](around:2000,38.264,-104.614);
 nwr["railway"~"station|halt"](37.10,-105.35,40.62,-104.45);
 nwr["public_transport"="station"]["name"~"Drake|Boulder Junction|Mineral|Union Station"](37.10,-105.35,40.62,-104.45);
);
out tags geom;
