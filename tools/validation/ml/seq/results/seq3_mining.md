# Hard-example mining: GT headings recovered (any h1-h6 predicted), systems = ['heuristic', 'B3', 'shipped', 'base_v4', 'numdrop30_v4']

Documents the models never trained on: pool0: 508 docs / 14101 GT heading lines, pool1: 39 docs / 815 GT heading lines.

### 1. numbered vs unnumbered GT headings

| subset | GT headings | % unnumbered | heuristic recall | B3 recall | shipped recall | base_v4 recall | numdrop30_v4 recall |
|---|---|---|---|---|---|---|---|
| all GT headings | 14916 | 45.7% | 0.634 | 0.814 | 0.836 | 0.854 | 0.854 |
| numbered | 8092 | 0.0% | 0.745 | 0.929 | 0.934 | 0.950 | 0.948 |
| **unnumbered** | 6824 | 100.0% | 0.503 | 0.678 | 0.719 | 0.740 | 0.743 |

### 2. by corpus (document type)

| subset | GT headings | % unnumbered | heuristic recall | B3 recall | shipped recall | base_v4 recall | numdrop30_v4 recall |
|---|---|---|---|---|---|---|---|
| round-trip (DOCX/ODT->PDF) / all | 1282 | 72.3% | 0.499 | 0.532 | 0.744 | 0.748 | 0.732 |
| round-trip (DOCX/ODT->PDF) / unnumbered | 927 | 100.0% | 0.352 | 0.385 | 0.677 | 0.684 | 0.675 |
| arXiv batch 1 / all | 2000 | 44.1% | 0.764 | 0.890 | 0.875 | 0.880 | 0.881 |
| arXiv batch 1 / unnumbered | 883 | 100.0% | 0.602 | 0.766 | 0.753 | 0.759 | 0.763 |
| arXiv batch 2 / all | 5723 | 45.2% | 0.633 | 0.824 | 0.836 | 0.865 | 0.865 |
| arXiv batch 2 / unnumbered | 2584 | 100.0% | 0.471 | 0.708 | 0.708 | 0.740 | 0.744 |
| arXiv batch 3 / all | 5096 | 37.5% | 0.638 | 0.856 | 0.858 | 0.868 | 0.871 |
| arXiv batch 3 / unnumbered | 1911 | 100.0% | 0.529 | 0.736 | 0.747 | 0.757 | 0.763 |
| PMC JATS (tagged, unseen) / all | 815 | 63.7% | 0.517 | 0.743 | 0.743 | 0.791 | 0.804 |
| PMC JATS (tagged, unseen) / unnumbered | 519 | 100.0% | 0.669 | 0.692 | 0.693 | 0.740 | 0.751 |

### 3. by font size relative to body (fontSizeRatioToBody)

| subset | GT headings | % unnumbered | heuristic recall | B3 recall | shipped recall | base_v4 recall | numdrop30_v4 recall |
|---|---|---|---|---|---|---|---|
| font ratio <1.0 (smaller than body) / unnumbered | 2218 | 100.0% | 0.129 | 0.520 | 0.524 | 0.560 | 0.565 |
| font ratio <1.0 (smaller than body) / numbered | 1421 | 0.0% | 0.475 | 0.889 | 0.907 | 0.937 | 0.932 |
| font ratio 1.0-1.05 (body size) / unnumbered | 1694 | 100.0% | 0.279 | 0.396 | 0.591 | 0.623 | 0.623 |
| font ratio 1.0-1.05 (body size) / numbered | 2394 | 0.0% | 0.492 | 0.830 | 0.857 | 0.890 | 0.881 |
| font ratio 1.05-1.15 / unnumbered | 544 | 100.0% | 0.851 | 0.911 | 0.894 | 0.915 | 0.925 |
| font ratio 1.05-1.15 / numbered | 1340 | 0.0% | 0.973 | 0.995 | 0.981 | 0.987 | 0.992 |
| font ratio 1.15-1.35 / unnumbered | 1232 | 100.0% | 0.963 | 0.965 | 0.942 | 0.940 | 0.946 |
| font ratio 1.15-1.35 / numbered | 2367 | 0.0% | 0.975 | 0.999 | 0.987 | 0.989 | 0.991 |
| font ratio >1.35 / unnumbered | 1136 | 100.0% | 0.901 | 0.984 | 0.965 | 0.965 | 0.962 |
| font ratio >1.35 / numbered | 570 | 0.0% | 0.995 | 0.998 | 0.992 | 0.991 | 0.992 |

### 3b. by size-tier rank within the document (`sizeTierRank`: 1 = largest font tier)

| subset | GT headings | % unnumbered | heuristic recall | B3 recall | shipped recall | base_v4 recall | numdrop30_v4 recall |
|---|---|---|---|---|---|---|---|
| size-tier rank 1 (largest) / unnumbered | 4499 | 100.0% | 0.697 | 0.774 | 0.833 | 0.847 | 0.849 |
| size-tier rank 1 (largest) / numbered | 6941 | 0.0% | 0.781 | 0.940 | 0.942 | 0.956 | 0.956 |
| size-tier rank 2 / unnumbered | 1099 | 100.0% | 0.252 | 0.483 | 0.535 | 0.553 | 0.559 |
| size-tier rank 2 / numbered | 882 | 0.0% | 0.580 | 0.867 | 0.900 | 0.929 | 0.920 |
| size-tier rank 3 (body) / unnumbered | 859 | 100.0% | 0.022 | 0.583 | 0.543 | 0.598 | 0.610 |
| size-tier rank 3 (body) / numbered | 213 | 0.0% | 0.404 | 0.837 | 0.816 | 0.859 | 0.843 |
| size-tier rank 4+ / unnumbered | 367 | 100.0% | 0.000 | 0.313 | 0.294 | 0.319 | 0.305 |
| size-tier rank 4+ / numbered | 56 | 0.0% | 0.250 | 0.875 | 0.875 | 0.896 | 0.889 |

### 4. by document length and boldness

| subset | GT headings | % unnumbered | heuristic recall | B3 recall | shipped recall | base_v4 recall | numdrop30_v4 recall |
|---|---|---|---|---|---|---|---|
| <25 pages / unnumbered | 3104 | 100.0% | 0.530 | 0.664 | 0.767 | 0.782 | 0.787 |
| <25 pages / numbered | 3498 | 0.0% | 0.752 | 0.943 | 0.959 | 0.966 | 0.969 |
| 25-100 pages / unnumbered | 2953 | 100.0% | 0.508 | 0.694 | 0.683 | 0.707 | 0.706 |
| 25-100 pages / numbered | 3329 | 0.0% | 0.769 | 0.945 | 0.935 | 0.953 | 0.947 |
| >100 pages / unnumbered | 767 | 100.0% | 0.377 | 0.674 | 0.664 | 0.695 | 0.708 |
| >100 pages / numbered | 1265 | 0.0% | 0.664 | 0.848 | 0.858 | 0.901 | 0.895 |
| bold / unnumbered | 3548 | 100.0% | 0.808 | 0.879 | 0.861 | 0.874 | 0.874 |
| not bold / unnumbered | 3276 | 100.0% | 0.172 | 0.461 | 0.566 | 0.595 | 0.602 |

### 5a. RETENTION: GT headings the shipped HEURISTIC already finds, kept by each system (the viewer only lets the model demote, so this is what users see)

| subset | GT headings | % unnumbered | heuristic recall | B3 recall | shipped recall | base_v4 recall | numdrop30_v4 recall |
|---|---|---|---|---|---|---|---|
| heuristic-found / numbered | 6031 | 0.0% | 1.000 | 1.000 | 0.980 | 0.981 | 0.982 |
| heuristic-found / **unnumbered** | 3433 | 100.0% | 1.000 | 0.977 | 0.931 | 0.935 | 0.935 |
| round-trip (DOCX/ODT->PDF) / heuristic-found unnumbered | 326 | 100.0% | 1.000 | 0.970 | 0.801 | 0.772 | 0.774 |
| arXiv batch 1 / heuristic-found unnumbered | 532 | 100.0% | 1.000 | 0.997 | 0.976 | 0.976 | 0.977 |
| arXiv batch 2 / heuristic-found unnumbered | 1218 | 100.0% | 1.000 | 0.988 | 0.952 | 0.957 | 0.955 |
| arXiv batch 3 / heuristic-found unnumbered | 1010 | 100.0% | 1.000 | 0.983 | 0.953 | 0.962 | 0.960 |
| PMC JATS (tagged, unseen) / heuristic-found unnumbered | 347 | 100.0% | 1.000 | 0.899 | 0.844 | 0.870 | 0.882 |

### 5b. where the missed GT headings go (`shipped`, all pools, seed 1 prediction)

| GT heading type | -> body | -> other | -> list_item | -> caption | -> table_cell | -> other classes | n |
|---|---|---|---|---|---|---|---|
| numbered | 2.3% | 2.2% | 0.4% | 0.1% | 0.1% | 0.2% | 8092 |
| unnumbered | 16.5% | 3.0% | 1.0% | 2.6% | 3.3% | 1.1% | 6824 |

### 6. most frequently demoted unnumbered GT headings (`shipped`, normalised first-48-char text, missed by >= 3 of 5 seeds if 5 seeds)

| heading text | missed / seen |
|---|---|
| references | 45 / 52 |
| lorentzian polynomials from tautological interse | 30 / 33 |
| ext | 25 / 25 |
| cox | 23 / 23 |
| method | 14 / 18 |
| fpsketch | 14 / 14 |
| pictureperfect: diffusion-based same-identity fa | 11 / 14 |
| abstract | 10 / 33 |
| minhash | 10 / 10 |
| results | 9 / 55 |
| 300 | 9 / 9 |
| unibody | 9 / 9 |
| wake components” | 8 / 9 |
| all shuffled | 8 / 8 |
| all-in-one-batch | 8 / 8 |
| one-at-a-time | 8 / 8 |
| prompt-ties | 8 / 8 |
| prompt-dare | 8 / 8 |
| streamingwas | 8 / 8 |
| losses, and other approaches | 7 / 36 |
| stored case excerpt | 7 / 7 |
| acknowledgements | 6 / 68 |
| all-samples (icl) | 6 / 6 |
| cv-greedy (icl) | 6 / 6 |
| treec | 6 / 6 |
| linear attention block | 6 / 6 |
| acknowledgments | 5 / 82 |
| esgpt | 5 / 5 |
| iterative refinement | 5 / 5 |
| culture | 5 / 5 |
| tward-s | 5 / 5 |
| dl3dv | 4 / 4 |
| analysis | 4 / 7 |
| parallel sampling | 4 / 4 |
| spring chain | 4 / 4 |
| all_shuffled | 4 / 4 |
| one_at_a_time | 4 / 4 |
| proactive elicitation | 4 / 4 |
| vaguebench | 4 / 4 |
| hyenadna | 4 / 4 |
