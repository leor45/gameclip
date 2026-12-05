using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using FortniteReplayReader;
using Unreal.Core.Models.Enums;

// gc-fortnite-replay <archivo.replay> [<id de Epic del jugador>]
//
// Emite UNA línea JSON por stdout y sale con 0; ante cualquier error, `{"ok":false,"error":"…"}` y 1.
// Los instantes van en ms desde el inicio de la repetición (`replayStart`, epoch ms UTC).
//
// El dueño se busca por el id de Epic que se pasa (sale del FortniteGame.log): la marca
// `IsReplayOwner` de la librería falta en la mayoría de repeticiones (7 de 10 en las del owner,
// sept. 2026). Sin id, se usa esa marca si está.

namespace GcFortniteReplay;

internal static class Program
{
    private static int Main(string[] args)
    {
        if (args.Length < 1)
        {
            return Fallo("uso: gc-fortnite-replay <archivo.replay> [<id de Epic>]");
        }
        var path = args[0];
        var owner = args.Length > 1 ? args[1].Trim() : "";
        try
        {
            var replay = new ReplayReader(Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance, ParseMode.Normal).ReadReplay(path);
            var ownerData = replay.PlayerData?.FirstOrDefault(p =>
                (owner.Length > 0 && (Igual(p.EpicId, owner) || Igual(p.PlayerId, owner))) ||
                (owner.Length == 0 && p.IsReplayOwner));
            var ownerId = owner.Length > 0 ? owner : ownerData?.EpicId ?? ownerData?.PlayerId ?? "";

            // El encabezado guarda la hora LOCAL del PC que grabó (coincide con el nombre del archivo).
            long? replayStart = null;
            if (replay.Info?.Timestamp is DateTime ts && ts.Year > 2000)
            {
                var local = ts.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(ts, DateTimeKind.Local) : ts;
                replayStart = new DateTimeOffset(local.ToUniversalTime()).ToUnixTimeMilliseconds();
            }

            var elims = new List<Elim>();
            foreach (var e in replay.Eliminations ?? [])
            {
                var ms = e.Info?.StartTime;
                if (ms is null) continue;
                elims.Add(new Elim
                {
                    Ms = ms.Value,
                    Knocked = e.Knocked,
                    Mine = ownerId.Length > 0 && (Igual(e.EliminatorInfo?.Id, ownerId) || Igual(e.Eliminator, ownerId)) && !e.IsSelfElimination,
                    Victim = ownerId.Length > 0 && (Igual(e.EliminatedInfo?.Id, ownerId) || Igual(e.Eliminated, ownerId)),
                    VictimIsBot = e.EliminatedInfo?.IsBot ?? false,
                    VictimId = e.EliminatedInfo?.Id ?? e.Eliminated,
                });
            }

            var result = new Result
            {
                Ok = true,
                OwnerFound = ownerData != null || elims.Any(x => x.Mine || x.Victim),
                Live = replay.Info?.IsLive ?? false,
                ReplayStart = replayStart,
                LengthMs = replay.Info?.LengthInMs,
                Playlist = replay.GameData?.CurrentPlaylist,
                Placement = replay.TeamStats?.Position,
                TotalPlayers = replay.TeamStats?.TotalPlayers,
                OwnerEliminations = replay.Stats?.Eliminations,
                Eliminations = elims.OrderBy(x => x.Ms).ToList(),
            };
            Console.Out.WriteLine(JsonSerializer.Serialize(result, Json.Default.Result));
            return 0;
        }
        catch (Exception ex)
        {
            return Fallo(ex.GetType().Name + ": " + ex.Message);
        }
    }

    private static bool Igual(string? a, string? b) =>
        !string.IsNullOrEmpty(a) && !string.IsNullOrEmpty(b) && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    private static int Fallo(string error)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(new Result { Ok = false, Error = error }, Json.Default.Result));
        return 1;
    }
}

internal sealed class Elim
{
    public long Ms { get; set; }
    public bool Knocked { get; set; }
    public bool Mine { get; set; }
    public bool Victim { get; set; }
    public bool VictimIsBot { get; set; }
    public string? VictimId { get; set; }
}

internal sealed class Result
{
    public bool Ok { get; set; }
    public string? Error { get; set; }
    public bool OwnerFound { get; set; }
    public bool Live { get; set; }
    public long? ReplayStart { get; set; }
    public long? LengthMs { get; set; }
    public string? Playlist { get; set; }
    public uint? Placement { get; set; }
    public uint? TotalPlayers { get; set; }
    public uint? OwnerEliminations { get; set; }
    public List<Elim> Eliminations { get; set; } = [];
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(Result))]
internal sealed partial class Json : JsonSerializerContext;
